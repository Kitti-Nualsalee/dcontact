/**
 * #1331 4c late replies of outside participants. A participant that answered a request with HTTP 202
 * sends its reply to the `replyUrl` of that request:
 *
 *   POST /api/v1/flow-callbacks/{tenantId}/{connectionId}
 *   X-DContact-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *   body: the reply of dc.participant.v1 (sessionId and turn name the request)
 *
 * - The signature uses the endpoint's own secret, so only who holds it can answer for that endpoint;
 *   an unknown tenant or endpoint, a switched-off endpoint and a wrong signature all answer the same 401.
 * - Only a request still waiting for its reply (AWAITING_CALLBACK) behind that endpoint is answered,
 *   once: marking it done and giving the reply to the flow happen in one transaction under the work's
 *   entry lock. A repeat of a reply already taken answers 200 so the sender stops retrying.
 * - A reply that breaks the contract is the participant failing: the flow takes `failed`.
 * - Nothing of the body is logged or echoed back.
 */
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { PARTICIPANT_LIMITS, parseParticipantReply } from '@d-contact/flow-engine';
import type { AccountSecretBox } from './account-identity.js';
import { connectionSealContext } from './flow-automation.js';
import { verifySignature } from './flow-outbound-http.js';
import type { DeliverFlowAnswer } from './flow-outbound-worker.js';

type Tx = Prisma.TransactionClient;

export type FlowCallbackCode =
  'ACCEPTED' | 'ALREADY_ANSWERED' | 'UNAUTHORIZED' | 'NOT_WAITING' | 'INVALID_REPLY' | 'TOO_LARGE';

export interface FlowCallbackResult {
  status: 200 | 401 | 409 | 413 | 422;
  code: FlowCallbackCode;
}

/** The URL a participant behind an endpoint sends late replies to; the same string is signed. */
export function flowReplyUrl(baseUrl: string, tenantId: string, connectionId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/v1/flow-callbacks/${tenantId}/${connectionId}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface WaitingRow {
  id: string;
  interaction_id: string;
  token: string | null;
  status: string;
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
    rawBody: Buffer;
    signature: string | undefined;
  }): Promise<FlowCallbackResult> {
    const unauthorized: FlowCallbackResult = { status: 401, code: 'UNAUTHORIZED' };
    const tenantId = input.tenantId.toLowerCase();
    const connectionId = input.connectionId.toLowerCase();
    const base = this.options.callbackBaseUrl;
    if (!UUID.test(tenantId) || !UUID.test(connectionId) || !this.box || !base) return unauthorized;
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
    const nowSec = Math.floor(this.now().getTime() / 1000);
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

    // the request this replies to: a participant behind this very endpoint
    const [row] = await this.tenant(tenantId, (tx) =>
      tx.$queryRaw<WaitingRow[]>(Prisma.sql`
        SELECT r.id, r.interaction_id, r.token, r.status
        FROM flow_outbound_requests r
        JOIN automation_participants p ON p.tenant_id = r.tenant_id AND p.id = r.participant_id
        WHERE r.tenant_id = ${tenantId}::uuid AND r.kind = 'PARTICIPANT'
          AND r.session_id = ${sessionId}::uuid AND r.turn = ${turn}
          AND p.connection_id = ${connectionId}::uuid`),
    );
    if (!row || !row.token) return { status: 409, code: 'NOT_WAITING' };
    if (row.status === 'DONE') return { status: 200, code: 'ALREADY_ANSWERED' };
    if (row.status !== 'AWAITING_CALLBACK') return { status: 409, code: 'NOT_WAITING' };

    const reply = parseParticipantReply(parsedBody, { sessionId, turn });
    const answered = { value: false };
    const claim = (status: 'DONE' | 'FAILED', result: string) => async (tx: Tx) => {
      const count = await tx.$executeRaw(Prisma.sql`
        UPDATE flow_outbound_requests
        SET status = ${status}, result = ${result}, payload = NULL,
          completed_at = ${this.now().toISOString()}::timestamptz
        WHERE tenant_id = ${tenantId}::uuid AND id = ${row.id}::uuid
          AND status = 'AWAITING_CALLBACK'`);
      answered.value = count === 1;
      return answered.value;
    };
    if (!reply.ok) {
      await this.deliver(
        tenantId,
        row.interaction_id,
        { type: 'participant.error', token: row.token, error: 'INVALID_REPLY' },
        claim('FAILED', reply.error),
      );
      return answered.value
        ? { status: 422, code: 'INVALID_REPLY' }
        : { status: 409, code: 'NOT_WAITING' };
    }
    await this.deliver(
      tenantId,
      row.interaction_id,
      { type: 'participant.reply', token: row.token, reply: reply.reply },
      claim('DONE', 'CALLBACK'),
    );
    // another delivery of the same reply took it between the read and the claim
    return answered.value
      ? { status: 200, code: 'ACCEPTED' }
      : { status: 200, code: 'ALREADY_ANSWERED' };
  }
}
