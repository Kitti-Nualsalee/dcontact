/**
 * #1331 4c late replies of outside participants. A participant that answered a request with HTTP 202
 * sends its reply to the `replyUrl` of that request:
 *
 *   POST /api/v1/flow-callbacks/{tenantId}/{connectionId}
 *   Content-Type: application/json
 *   X-DContact-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.POST.<path>.<raw body>")>
 *     where <path> is the path (and query) of the replyUrl
 *   body: the reply of dc.participant.v1 (sessionId and turn name the request)
 *
 * - The signature uses the endpoint's own secret, so only who holds it can answer for that endpoint;
 *   an unknown tenant or endpoint, a switched-off endpoint and a wrong signature all answer the same 401.
 * - Only a request still waiting for its reply (sent, or answered 202) behind that endpoint, whose flow
 *   still waits on it, is answered, once: marking it done and giving the reply to the flow happen in one transaction under the work's
 *   entry lock. A repeat of a reply already taken answers 200 so the sender stops retrying.
 * - A reply that breaks the contract is the participant failing: the flow takes `failed`.
 * - Nothing of the body is logged or echoed back.
 */
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { PARTICIPANT_LIMITS, parseParticipantReply } from '@d-contact/flow-engine';
import type { AccountSecretBox } from './account-identity.js';
import { connectionSealContext } from './flow-automation.js';
import { signatureFresh, verifySignature } from './flow-outbound-http.js';
import type { DeliverFlowAnswer } from './flow-outbound-worker.js';

type Tx = Prisma.TransactionClient;

export type FlowCallbackCode =
  | 'ACCEPTED'
  | 'ALREADY_ANSWERED'
  | 'UNAUTHORIZED'
  | 'NOT_WAITING'
  | 'INVALID_REPLY'
  | 'TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'RATE_LIMITED';

export interface FlowCallbackResult {
  status: 200 | 401 | 409 | 413 | 415 | 422 | 429;
  code: FlowCallbackCode;
}

/**
 * FLOW_CALLBACK_BASE_URL as this API is reached from outside: an http(s) URL with no query or fragment.
 * Anything else is ignored (with a log line), so a mistyped setting cannot break every bot's request.
 */
export function parseCallbackBaseUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.search && !url.hash)
      return url.toString().replace(/\/+$/, '');
  } catch {
    // reported below
  }
  console.error(JSON.stringify({ event: 'flow.callback_base_invalid' }));
  return undefined;
}

/** The URL a participant behind an endpoint sends late replies to; its path is what is signed. */
export function flowReplyUrl(baseUrl: string, tenantId: string, connectionId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/v1/flow-callbacks/${tenantId}/${connectionId}`;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface WaitingRow {
  id: string;
  interaction_id: string;
  run_id: string;
  token: string | null;
  status: string;
  result: string | null;
}

export class FlowCallbacks {
  private readonly now: () => Date;

  constructor(
    private readonly database: PrismaClient,
    private readonly box: AccountSecretBox | null,
    private readonly deliver: DeliverFlowAnswer,
    private readonly options: {
      /** FLOW_CALLBACK_BASE_URL; without it no late reply is taken */
      callbackBaseUrl?: string;
      now?: () => Date;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  async receive(input: {
    tenantId: string;
    connectionId: string;
    rawBody: Buffer | undefined;
    signature: string | undefined;
  }): Promise<FlowCallbackResult> {
    const unauthorized: FlowCallbackResult = { status: 401, code: 'UNAUTHORIZED' };
    const tenantId = input.tenantId.toLowerCase();
    const connectionId = input.connectionId.toLowerCase();
    const base = this.options.callbackBaseUrl;
    const nowSec = Math.floor(this.now().getTime() / 1000);
    // everything that costs nothing comes before the database: shape of the ids, of the header, its age
    if (!UUID.test(tenantId) || !UUID.test(connectionId) || !this.box || !base) return unauthorized;
    if (!signatureFresh(input.signature, nowSec)) return unauthorized;
    // the JSON body parser keeps the raw bytes only for a JSON body
    if (!input.rawBody) return { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' };
    if (input.rawBody.length > PARTICIPANT_LIMITS.replyBytes)
      return { status: 413, code: 'TOO_LARGE' };
    const body = input.rawBody.toString('utf8');
    const box = this.box;

    const secret = await this.tenant(tenantId, async (tx) => {
      const connection = await tx.flowConnection.findFirst({
        where: { tenantId, id: connectionId, enabled: true },
        select: { secretSealed: true },
      });
      if (!connection?.secretSealed) return null;
      try {
        return box.open(connection.secretSealed, connectionSealContext(tenantId, connectionId));
      } catch {
        return null;
      }
    });
    const signed = { method: 'POST', url: flowReplyUrl(base, tenantId, connectionId), body };
    if (!secret || !verifySignature(secret, input.signature, signed, nowSec)) return unauthorized;

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body);
    } catch {
      return { status: 422, code: 'INVALID_REPLY' };
    }
    const named = parsedBody as { sessionId?: unknown; turn?: unknown } | null;
    const sessionId = typeof named?.sessionId === 'string' ? named.sessionId.toLowerCase() : '';
    const turn = named?.turn;
    if (!UUID.test(sessionId) || typeof turn !== 'number' || !Number.isInteger(turn) || turn < 1)
      return { status: 422, code: 'INVALID_REPLY' };

    // the request this replies to: a participant behind this very endpoint, still switched on
    const [row] = await this.tenant(tenantId, (tx) =>
      tx.$queryRaw<WaitingRow[]>(Prisma.sql`
        SELECT r.id, r.interaction_id, r.run_id, r.token, r.status, r.result
        FROM flow_outbound_requests r
        JOIN automation_participants p ON p.tenant_id = r.tenant_id AND p.id = r.participant_id
        WHERE r.tenant_id = ${tenantId}::uuid AND r.kind = 'PARTICIPANT'
          AND r.session_id = ${sessionId}::uuid AND r.turn = ${turn}
          AND p.connection_id = ${connectionId}::uuid AND p.enabled`),
    );
    if (!row || !row.token) return { status: 409, code: 'NOT_WAITING' };
    if (row.status === 'DONE' && row.result === 'CALLBACK')
      return { status: 200, code: 'ALREADY_ANSWERED' };
    // SENDING too: a bot may reply before (or without) its 202 reached the worker; the worker's own
    // update then finds the row no longer SENDING and leaves it
    if (row.status !== 'AWAITING_CALLBACK' && row.status !== 'SENDING')
      return { status: 409, code: 'NOT_WAITING' };

    const reply = parseParticipantReply(parsedBody, { sessionId, turn });
    const outcome = { value: 'LOST' as 'TAKEN' | 'STALE' | 'LOST' };
    const token = row.token;
    const claim = (status: 'DONE' | 'FAILED', result: string) => async (tx: Tx) => {
      // the flow must still wait on this very request, or the reply has no one to go to
      const [run] = await tx.$queryRaw<{ token: string | null }[]>(Prisma.sql`
        SELECT state->'wait'->>'token' AS token FROM flow_runs
        WHERE tenant_id = ${tenantId}::uuid AND id = ${row.run_id}::uuid AND ended_at IS NULL`);
      const current = run?.token === token;
      const count = await tx.$executeRaw(Prisma.sql`
        UPDATE flow_outbound_requests
        SET status = ${current ? status : 'FAILED'}, result = ${current ? result : 'STALE'},
          payload = NULL, completed_at = ${this.now().toISOString()}::timestamptz
        WHERE tenant_id = ${tenantId}::uuid AND id = ${row.id}::uuid
          AND status IN ('AWAITING_CALLBACK', 'SENDING')`);
      if (count === 1) outcome.value = current ? 'TAKEN' : 'STALE';
      return count === 1 && current;
    };
    const event = reply.ok
      ? ({ type: 'participant.reply', token, reply: reply.reply } as const)
      : ({ type: 'participant.error', token, error: 'INVALID_REPLY' } as const);
    await this.deliver(
      tenantId,
      row.interaction_id,
      event,
      claim(reply.ok ? 'DONE' : 'FAILED', reply.ok ? 'CALLBACK' : reply.error),
    );
    if (outcome.value === 'STALE') return { status: 409, code: 'NOT_WAITING' };
    if (outcome.value === 'LOST')
      // another delivery took the row between the read and the claim
      return reply.ok
        ? { status: 200, code: 'ALREADY_ANSWERED' }
        : { status: 409, code: 'NOT_WAITING' };
    return reply.ok ? { status: 200, code: 'ACCEPTED' } : { status: 422, code: 'INVALID_REPLY' };
  }
}
