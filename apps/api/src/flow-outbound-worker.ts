/**
 * #1331 sends what flows wrote to `flow_outbound_requests` (ADR-042 §10, plan §5.9).
 *
 * - A round claims rows with its own token and a lease, like the LINE outbox: a worker that dies leaves
 *   its rows to be taken again after the lease.
 * - The HTTP request runs outside any transaction, so no lock is held while an outside system answers.
 * - The answer goes back to the flow in a new transaction under the work's entry lock, together with
 *   marking the row done; a row another round took over is never answered twice.
 * - A request whose flow no longer waits on it (the token moved on) is not sent.
 * - What the customer said is cleared from the row once it is done; done rows are deleted after 7 days.
 */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  PARTICIPANT_LIMITS,
  parseParticipantReply,
  type FlowEvent,
  type FlowRunState,
  type ParticipantRequestV1,
} from '@d-contact/flow-engine';
import type { AccountSecretBox } from './account-identity.js';
import { connectionSealContext } from './flow-automation.js';
import { sendOutbound, signature, type OutboundResult } from './flow-outbound-http.js';

type Tx = Prisma.TransactionClient;

export type FlowAnswer = Extract<
  FlowEvent,
  { type: 'participant.reply' | 'participant.error' | 'http.result' }
>;

/** gives an answer to the flow; `claim` marks the row done in the same transaction and says whether it
 * was still this round's to answer */
export type DeliverFlowAnswer = (
  tenantId: string,
  interactionId: string,
  answer: FlowAnswer,
  claim: (tx: Tx) => Promise<boolean>,
) => Promise<void>;

export interface FlowOutboundWorkerOptions {
  allowPrivate: boolean;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
  send?: typeof sendOutbound;
  /** pause before an API call is tried again */
  retryDelayMs?: number;
  /**
   * #1365 where an endpoint's late replies go (FLOW_CALLBACK_BASE_URL). A voice flow writes its bot's request in
   * the telephony node, which does not have that setting, so the worker adds it before sending.
   */
  replyUrl?: (tenantId: string, connectionId: string) => string | undefined;
}

const LEASE_MS = 90_000;
const BATCH = 20;
/** after a kick: look at once, then again when the flow's transaction had not committed yet */
const KICK_DELAYS_MS = [50, 300, 1_000];
/** claims of one request before it is given up (each lost claim means a worker stopped mid-send) */
const MAX_ATTEMPTS = 3;
/** a request nobody could send in this long is given up and its text cleared */
const STUCK_MS = 30 * 60_000;
/** a participant that said it would answer later and has not, is given up after this long */
const AWAITING_GIVE_UP_MS = 10 * 60_000;
/** #1365 a voice bot reports at the end of its call, which may last a voice BOT session (15 minutes) */
const VOICE_AWAITING_GIVE_UP_MS = 20 * 60_000;
/** #1365 how often the tenants with voice bots are looked at again for their list */
const VOICE_TENANTS_MS = 15_000;
const KEEP_DONE_MS = 7 * 86_400_000;

interface ClaimedRow {
  id: string;
  run_id: string;
  interaction_id: string;
  kind: 'PARTICIPANT' | 'HTTP';
  token: string | null;
  session_id: string | null;
  turn: number | null;
  participant_id: string | null;
  connection_id: string | null;
  payload: Record<string, unknown>;
  attempts: number;
}

interface Endpoint {
  id: string;
  baseUrl: string;
  timeoutMs: number;
  secret: string;
}

function errorFields(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    error: error instanceof Error ? error.name : 'Unknown',
    code: typeof code === 'string' || typeof code === 'number' ? String(code) : null,
  };
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export class FlowOutboundWorker {
  private readonly worker = `${hostname()}:${process.pid}`;
  private readonly pending = new Set<string>();
  private readonly running = new Set<Promise<unknown>>();
  private readonly now: () => Date;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly send: typeof sendOutbound;

  constructor(
    private readonly database: PrismaClient,
    private readonly box: AccountSecretBox | null,
    private readonly deliver: DeliverFlowAnswer,
    private readonly options: FlowOutboundWorkerOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((event) => console.error(JSON.stringify(event)));
    this.send = options.send ?? sendOutbound;
  }

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  /**
   * A flow wrote a request inside its transaction, which may not have committed yet: look soon, and
   * again a little later when nothing was there to take, so a slow commit does not wait for the loop.
   */
  kick(tenantId: string): void {
    this.pending.add(tenantId);
    const attempt = (index: number) => {
      const timer = setTimeout(() => {
        const work = this.round(tenantId)
          .then(({ claimed }) => {
            if (!claimed && index + 1 < KICK_DELAYS_MS.length) attempt(index + 1);
          })
          .catch((error: unknown) =>
            this.log({ event: 'flow.outbound_failed', tenantId, ...errorFields(error) }),
          );
        this.running.add(work);
        void work.finally(() => this.running.delete(work));
      }, KICK_DELAYS_MS[index]);
      timer.unref?.();
    };
    attempt(0);
  }

  /** Resolves when the work started by `kick` has finished (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  /**
   * Finds the tenants with requests waiting, e.g. after a restart, and tidies every tenant's rows (also
   * of tenants that are no longer active), so no customer text stays in a row nobody will send.
   */
  async discover(): Promise<void> {
    const tenants = await this.database.tenant.findMany({
      select: { id: true, lifecycleStatus: true },
    });
    const now = this.now();
    for (const { id, lifecycleStatus } of tenants) {
      const waiting = await this.tenant(id, async (tx) => {
        await this.tidy(tx, id, now, lifecycleStatus !== 'ACTIVE');
        return tx.flowOutboundRequest.count({
          where: { tenantId: id, status: { in: ['PENDING', 'SENDING', 'AWAITING_CALLBACK'] } },
        });
      });
      if (waiting > 0 && lifecycleStatus === 'ACTIVE') this.pending.add(id);
    }
  }

  private voiceTenants: { ids: string[]; at: number } = { ids: [], at: -Infinity };

  /**
   * #1365 a round for every tenant with a voice bot switched on. Their requests are written in the telephony node,
   * which cannot wake this worker, so they are looked for every second; a round with nothing to send is one query.
   */
  /** #1365 a voice bot of this tenant was added or switched on: its requests are sent from the next second */
  noteVoiceBot(tenantId: string): void {
    if (!this.voiceTenants.ids.includes(tenantId))
      this.voiceTenants = { ...this.voiceTenants, ids: [...this.voiceTenants.ids, tenantId] };
  }

  async runVoice(): Promise<void> {
    const now = this.now().getTime();
    if (now - this.voiceTenants.at >= VOICE_TENANTS_MS) {
      const tenants = await this.database.tenant.findMany({
        where: { lifecycleStatus: 'ACTIVE' },
        select: { id: true },
      });
      const ids: string[] = [];
      for (const { id } of tenants) {
        const voice = await this.tenant(id, (tx) =>
          tx.automationParticipant.count({
            where: { tenantId: id, kind: 'VOICE_SIP', enabled: true },
          }),
        );
        if (voice > 0) ids.push(id);
      }
      this.voiceTenants = { ids, at: now };
    }
    await Promise.all(
      this.voiceTenants.ids.map(async (tenantId) => {
        try {
          // one light read a second; the round (and its tidying) only when a request waits
          const waiting = await this.tenant(tenantId, (tx) =>
            tx.flowOutboundRequest.findFirst({
              where: { tenantId, status: 'PENDING' },
              select: { id: true },
            }),
          );
          if (waiting) await this.round(tenantId);
        } catch (error) {
          this.log({ event: 'flow.outbound_failed', tenantId, ...errorFields(error) });
        }
      }),
    );
  }

  /** One round for every tenant with requests waiting; tenants do not wait for each other. */
  async runAll(): Promise<void> {
    await Promise.all(
      [...this.pending].map(async (tenantId) => {
        try {
          if (!(await this.run(tenantId))) this.pending.delete(tenantId);
        } catch (error) {
          this.log({ event: 'flow.outbound_failed', tenantId, ...errorFields(error) });
        }
      }),
    );
  }

  /**
   * One round for a tenant. Rounds may overlap (in this process or another): each claims its own rows
   * with SKIP LOCKED. Returns whether requests are still waiting.
   */
  async run(tenantId: string): Promise<boolean> {
    return (await this.round(tenantId)).waiting;
  }

  private async round(tenantId: string): Promise<{ claimed: number; waiting: boolean }> {
    const now = this.now();
    const claim = `${this.worker}:${randomUUID()}`;
    const claimed = await this.tenant(tenantId, async (tx) => {
      await this.tidy(tx, tenantId, now);
      const rows = await tx.$queryRaw<ClaimedRow[]>(Prisma.sql`
        SELECT id, run_id, interaction_id, kind, token, session_id, turn, participant_id, connection_id,
          payload, attempts
        FROM flow_outbound_requests
        WHERE tenant_id = ${tenantId}::uuid
          AND (status = 'PENDING'
            OR (status = 'SENDING'
              AND locked_at < ${new Date(now.getTime() - LEASE_MS).toISOString()}::timestamptz))
        ORDER BY created_at, id LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED`);
      // a request that keeps losing its worker (a crash while sending) is given up, not sent forever
      const tired = rows.filter((row) => row.attempts >= MAX_ATTEMPTS);
      if (tired.length)
        await tx.$executeRaw(Prisma.sql`
          UPDATE flow_outbound_requests
          SET status = 'FAILED', result = 'TOO_MANY_ATTEMPTS', payload = NULL,
            completed_at = ${now.toISOString()}::timestamptz
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${tired.map((row) => row.id)}::uuid[])`);
      rows.splice(0, rows.length, ...rows.filter((row) => row.attempts < MAX_ATTEMPTS));
      if (rows.length)
        await tx.$executeRaw(Prisma.sql`
          UPDATE flow_outbound_requests
          SET status = 'SENDING', locked_at = ${now.toISOString()}::timestamptz, locked_by = ${claim},
            attempts = attempts + 1
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${rows.map((row) => row.id)}::uuid[])`);
      return rows;
    });
    // sent side by side: one slow bot must not make the next chat's request wait past its turn
    await Promise.all(claimed.map((row) => this.handleSafely(tenantId, row, claim)));
    const waiting = await this.tenant(tenantId, (tx) =>
      tx.flowOutboundRequest.count({
        where: { tenantId, status: { in: ['PENDING', 'SENDING', 'AWAITING_CALLBACK'] } },
      }),
    );
    return { claimed: claimed.length, waiting: waiting > 0 };
  }

  private async handleSafely(tenantId: string, row: ClaimedRow, claim: string): Promise<void> {
    {
      try {
        await this.handle(tenantId, row, claim);
      } catch (error) {
        // one request's failure must not stop the others; its flow times out on its own
        this.log({
          event: 'flow.outbound_request_failed',
          tenantId,
          requestId: row.id,
          ...errorFields(error),
        });
        await this.tenant(tenantId, (tx) =>
          this.finish(tx, tenantId, row.id, claim, 'FAILED', 'ERROR'),
        );
      }
    }
  }

  /** Gives up answers that never came and deletes old rows. */
  private async tidy(tx: Tx, tenantId: string, now: Date, inactive = false) {
    // a tenant that stopped, or a request nobody could send for long: nothing will send it any more
    await tx.$executeRaw(Prisma.sql`
      UPDATE flow_outbound_requests
      SET status = 'FAILED', result = 'GIVEN_UP', payload = NULL,
        completed_at = ${now.toISOString()}::timestamptz
      WHERE tenant_id = ${tenantId}::uuid AND status IN ('PENDING', 'SENDING')
        AND (${inactive} OR created_at < ${new Date(now.getTime() - STUCK_MS).toISOString()}::timestamptz)`);
    await tx.$executeRaw(Prisma.sql`
      UPDATE flow_outbound_requests
      SET status = 'FAILED', result = 'NO_CALLBACK', payload = NULL,
        completed_at = ${now.toISOString()}::timestamptz
      WHERE tenant_id = ${tenantId}::uuid AND status = 'AWAITING_CALLBACK'
        AND locked_at < CASE WHEN payload->>'channel' = 'VOICE'
          THEN ${new Date(now.getTime() - VOICE_AWAITING_GIVE_UP_MS).toISOString()}::timestamptz
          ELSE ${new Date(now.getTime() - AWAITING_GIVE_UP_MS).toISOString()}::timestamptz END`);
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM flow_outbound_requests WHERE tenant_id = ${tenantId}::uuid AND id IN (
        SELECT id FROM flow_outbound_requests WHERE tenant_id = ${tenantId}::uuid
          AND completed_at < ${new Date(now.getTime() - KEEP_DONE_MS).toISOString()}::timestamptz
        LIMIT 500)`);
  }

  /** Marks a row this round still holds; false when another round took it over. */
  private async finish(
    tx: Tx,
    tenantId: string,
    id: string,
    claim: string,
    status: 'DONE' | 'FAILED' | 'AWAITING_CALLBACK',
    result: string,
  ): Promise<boolean> {
    const done = status !== 'AWAITING_CALLBACK';
    const count = await tx.$executeRaw(Prisma.sql`
      UPDATE flow_outbound_requests
      SET status = ${status}, result = ${result},
        payload = ${done ? Prisma.sql`NULL` : Prisma.sql`payload`},
        completed_at = ${done ? this.now().toISOString() : null}::timestamptz,
        locked_at = ${this.now().toISOString()}::timestamptz
      WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid AND status = 'SENDING'
        AND locked_by = ${claim}`);
    return count === 1;
  }

  /** Whether the run still waits on this token (read again before an outside system is called). */
  private async current(tenantId: string, row: ClaimedRow): Promise<boolean> {
    if (!row.token) return true;
    const [run] = await this.tenant(tenantId, (tx) =>
      tx.$queryRaw<{ state: FlowRunState }[]>(Prisma.sql`
        SELECT state FROM flow_runs
        WHERE tenant_id = ${tenantId}::uuid AND id = ${row.run_id}::uuid AND ended_at IS NULL`),
    );
    return run?.state.wait?.token === row.token;
  }

  private async endpoint(tenantId: string, row: ClaimedRow): Promise<Endpoint | null> {
    return this.tenant(tenantId, async (tx) => {
      // a participant switched off stops talking at once, also inside a session it had started
      const connectionId =
        row.connection_id ??
        (
          await tx.automationParticipant.findFirst({
            where: { tenantId, id: row.participant_id ?? undefined, enabled: true },
            select: { connectionId: true },
          })
        )?.connectionId;
      if (!connectionId) return null;
      const connection = await tx.flowConnection.findFirst({
        where: { tenantId, id: connectionId, enabled: true },
        select: { id: true, baseUrl: true, timeoutMs: true, secretSealed: true },
      });
      // nothing is sent unsigned: without the key or the secret the endpoint is unavailable
      if (!connection?.secretSealed || !this.box) return null;
      let secret: string;
      try {
        secret = this.box.open(
          connection.secretSealed,
          connectionSealContext(tenantId, connection.id),
        );
      } catch {
        return null;
      }
      return {
        id: connection.id,
        baseUrl: connection.baseUrl,
        timeoutMs: connection.timeoutMs,
        secret,
      };
    });
  }

  private headers(
    endpoint: Endpoint,
    request: { method: string; url: string; body: string },
    key: string,
  ): Record<string, string> {
    const timestamp = Math.floor(this.now().getTime() / 1000);
    return {
      'idempotency-key': key,
      'x-dcontact-signature': signature(endpoint.secret, timestamp, request),
    };
  }

  private async handle(tenantId: string, row: ClaimedRow, claim: string): Promise<void> {
    const settle = (status: 'DONE' | 'FAILED' | 'AWAITING_CALLBACK', result: string) =>
      this.tenant(tenantId, (tx) => this.finish(tx, tenantId, row.id, claim, status, result));
    const answer = (event: FlowAnswer, status: 'DONE' | 'FAILED', result: string) =>
      this.deliver(tenantId, row.interaction_id, event, (tx) =>
        this.finish(tx, tenantId, row.id, claim, status, result),
      );

    if (!(await this.current(tenantId, row))) return void (await settle('DONE', 'STALE'));
    const endpoint = await this.endpoint(tenantId, row);
    if (!endpoint) {
      if (!row.token) return void (await settle('FAILED', 'NO_ENDPOINT'));
      return answer(
        row.kind === 'HTTP'
          ? { type: 'http.result', token: row.token, ok: false }
          : { type: 'participant.error', token: row.token, error: 'UNAVAILABLE' },
        'FAILED',
        'NO_ENDPOINT',
      );
    }
    if (row.kind === 'PARTICIPANT')
      return this.participant(tenantId, row, endpoint, settle, answer);
    return this.http(row, endpoint, answer);
  }

  private async participant(
    tenantId: string,
    row: ClaimedRow,
    endpoint: Endpoint,
    settle: (status: 'DONE' | 'FAILED' | 'AWAITING_CALLBACK', result: string) => Promise<boolean>,
    answer: (event: FlowAnswer, status: 'DONE' | 'FAILED', result: string) => Promise<void>,
  ) {
    let request = row.payload as unknown as ParticipantRequestV1;
    if (request.channel === 'VOICE' && !request.replyUrl) {
      const replyUrl = this.options.replyUrl?.(tenantId, endpoint.id);
      if (replyUrl) request = { ...request, replyUrl };
    }
    const body = JSON.stringify(request);
    const result = await this.send(
      {
        url: endpoint.baseUrl,
        method: 'POST',
        body,
        headers: this.headers(
          endpoint,
          { method: 'POST', url: endpoint.baseUrl, body },
          `${request.sessionId}:${request.turn}`,
        ),
        timeoutMs: Math.min(request.deadlineMs, endpoint.timeoutMs),
      },
      { allowPrivate: this.options.allowPrivate, maxBytes: PARTICIPANT_LIMITS.replyBytes },
    );
    const code = result.kind === 'response' ? String(result.status) : result.code;
    // the end of a session needs no answer
    if (!row.token)
      return void (await settle(result.kind === 'response' ? 'DONE' : 'FAILED', code));
    // a later reply is taken only where this request said where to send it
    if (result.kind === 'response' && result.status === 202 && request.replyUrl)
      return void (await settle('AWAITING_CALLBACK', code));
    if (result.kind !== 'response' || result.status !== 200)
      return answer(
        {
          type: 'participant.error',
          token: row.token,
          // no answer in time is a timeout for the flow; anything else is a failure
          error: result.kind === 'error' && result.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNAVAILABLE',
        },
        'FAILED',
        code,
      );
    const parsed = parseParticipantReply(parseJson(result.body), {
      sessionId: request.sessionId,
      turn: request.turn,
    });
    if (!parsed.ok)
      return answer(
        { type: 'participant.error', token: row.token, error: 'INVALID_REPLY' },
        'FAILED',
        parsed.error,
      );
    return answer(
      { type: 'participant.reply', token: row.token, reply: parsed.reply },
      'DONE',
      code,
    );
  }

  private async http(
    row: ClaimedRow,
    endpoint: Endpoint,
    answer: (event: FlowAnswer, status: 'DONE' | 'FAILED', result: string) => Promise<void>,
  ) {
    const payload = row.payload as {
      method: 'GET' | 'POST';
      path: string;
      body?: Record<string, unknown>;
      timeoutMs: number;
      retries: number;
      idempotencyKey: string;
    };
    const body = payload.method === 'POST' ? JSON.stringify(payload.body ?? {}) : undefined;
    let result: OutboundResult = { kind: 'error', code: 'NETWORK' };
    for (let attempt = 0; attempt <= payload.retries; attempt += 1) {
      if (attempt > 0)
        await new Promise((resolve) =>
          setTimeout(resolve, (this.options.retryDelayMs ?? 200) * attempt),
        );
      result = await this.send(
        {
          url: `${endpoint.baseUrl}${payload.path}`,
          method: payload.method,
          ...(body !== undefined ? { body } : {}),
          headers: this.headers(
            endpoint,
            { method: payload.method, url: `${endpoint.baseUrl}${payload.path}`, body: body ?? '' },
            payload.idempotencyKey,
          ),
          timeoutMs: Math.min(payload.timeoutMs, endpoint.timeoutMs),
        },
        { allowPrivate: this.options.allowPrivate, maxBytes: PARTICIPANT_LIMITS.replyBytes },
      );
      // tried again only when the endpoint could not take it; a refused address never improves
      const again =
        (result.kind === 'error' &&
          result.code !== 'BLOCKED_ADDRESS' &&
          result.code !== 'INVALID_URL') ||
        (result.kind === 'response' && (result.status >= 500 || result.status === 429));
      if (!again) break;
    }
    const token = row.token!;
    if (result.kind !== 'response')
      return answer({ type: 'http.result', token, ok: false }, 'FAILED', result.code);
    return answer(
      { type: 'http.result', token, ok: true, status: result.status, body: parseJson(result.body) },
      result.status >= 200 && result.status < 300 ? 'DONE' : 'FAILED',
      String(result.status),
    );
  }
}
