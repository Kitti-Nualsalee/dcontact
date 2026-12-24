/**
 * #1331 the registry a flow reaches outside through (ADR-042 §10, plan §5.9):
 *
 * - connections: an outside endpoint (base URL, timeout) and the secret its requests are signed with.
 *   The secret is made here, shown once when it is made, and kept sealed; no answer carries it again.
 * - participants: who a BOT node hands a conversation to. `SIMULATOR` answers from a script inside the
 *   API; `EXTERNAL_HTTP` is a bot or AI agent behind a connection; `VOICE_SIP` (#1365) is a voice bot that
 *   gets its start request through a connection and takes the call at an outside number.
 *
 * An Admin changes them, a Supervisor reads them (the same split as flows). Nothing is deleted: a flow
 * version may still name a connection or a participant, so it is switched off instead. Every change is
 * audited without the secret.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { parseSimulatorScript, type SimulatorScript } from '@d-contact/flow-engine';
import { OUTBOUND_EXTERNAL_NUMBER } from '@d-contact/shared';
import type { AccountSecretBox } from './account-identity.js';
import { FlowError, flowUuid } from './flow-errors.js';
import { REDACT_KINDS } from './flow-automation-redact.js';

type Tx = Prisma.TransactionClient;

export interface AutomationActor {
  tenantId: string;
  userId: string;
}

export const CONNECTION_TIMEOUT_MS = Object.freeze({ min: 200, max: 20_000, default: 5_000 });
const NAME_MAX = 80;
const URL_MAX = 500;
const SESSION_LIMIT_MAX = 10_000_000;

/** the context a sealed secret is bound to: moved to another row or tenant it cannot be opened */
export function connectionSealContext(tenantId: string, connectionId: string): string {
  return `flow-connection:v1:${tenantId}:${connectionId}:secret`;
}

export interface ConnectionView {
  id: string;
  name: string;
  baseUrl: string;
  timeoutMs: number;
  enabled: boolean;
  revision: number;
  /** last characters of the secret, to tell which one the endpoint holds */
  secretHint: string | null;
  updatedAt: string;
}

export const PARTICIPANT_KINDS = ['SIMULATOR', 'EXTERNAL_HTTP', 'VOICE_SIP'] as const;
export type ParticipantKind = (typeof PARTICIPANT_KINDS)[number];

export interface ParticipantView {
  id: string;
  name: string;
  kind: ParticipantKind;
  connectionId: string | null;
  script: SimulatorScript | null;
  /** VOICE_SIP: the outside number the call goes to */
  dialNumber: string | null;
  redact: string[];
  monthlySessionLimit: number | null;
  /** sessions started since the first of this month (UTC) */
  sessionsThisMonth: number;
  enabled: boolean;
  revision: number;
  updatedAt: string;
}

const CONNECTION_SELECT = {
  id: true,
  name: true,
  baseUrl: true,
  timeoutMs: true,
  enabled: true,
  revision: true,
  secretHint: true,
  updatedAt: true,
} as const;

function connectionView(
  row: Prisma.FlowConnectionGetPayload<{ select: typeof CONNECTION_SELECT }>,
) {
  return { ...row, updatedAt: row.updatedAt.toISOString() } satisfies ConnectionView;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const invalid = (field: string) => new FlowError('VALIDATION_FAILED', { field });

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.normalize('NFC').trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!name || [...name].length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name))
    throw invalid('name');
  return name;
}

function parseInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw invalid(field);
  return value;
}

function parseBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw invalid(field);
  return value;
}

/**
 * A base URL: https (http only where internal endpoints are allowed), a host, an optional path, no
 * credentials, query or fragment. Whether the host resolves to an allowed address is checked when it is
 * called, because DNS answers change.
 */
export function parseBaseUrl(value: unknown, allowPlainHttp: boolean): string {
  if (typeof value !== 'string' || value.length > URL_MAX) throw invalid('baseUrl');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('baseUrl');
  }
  const scheme = url.protocol === 'https:' || (allowPlainHttp && url.protocol === 'http:');
  if (!scheme || url.username || url.password || url.search || url.hash || !url.hostname)
    throw invalid('baseUrl');
  const text = `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')}`;
  if (!/^https?:\/\/[^/?#\s]+(\/[^?#\s]*)?$/.test(text)) throw invalid('baseUrl');
  return text;
}

function parseRedact(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.some((kind) => !(REDACT_KINDS as readonly unknown[]).includes(kind))
  )
    throw invalid('redact');
  return REDACT_KINDS.filter((kind) => value.includes(kind));
}

function parseRevision(value: unknown): number {
  return parseInteger(value, 'expectedRevision', 1, 2_147_483_647);
}

function newSecret(): string {
  // 32 random bytes; shown once, then only its hint
  return `dcs_${randomBytes(32).toString('base64url')}`;
}

function firstOfMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

async function roleOf(tx: Tx, actor: AutomationActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new FlowError('FORBIDDEN');
  return user.role;
}

async function requireAdmin(tx: Tx, actor: AutomationActor): Promise<void> {
  if ((await roleOf(tx, actor)) !== 'ADMIN') throw new FlowError('FORBIDDEN');
}

function nameTaken(error: unknown): boolean {
  // the unique index is on an expression, so Prisma reports no target; any P2002 here is the name
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export interface FlowAutomationOptions {
  /** `FLOW_CONNECTIONS_ALLOW_PRIVATE=on`: plain http and internal endpoints (dev and Solo only) */
  allowPrivate: boolean;
  now?: () => Date;
  /** #1365 a voice bot was added or changed: the worker that sends voice bots' requests looks at the tenant at once */
  onVoiceBot?: (tenantId: string) => void;
}

export class FlowAutomation {
  private readonly now: () => Date;

  constructor(
    private readonly database: PrismaClient,
    private readonly box: AccountSecretBox | null,
    private readonly options: FlowAutomationOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  private audit(
    tx: Tx,
    actor: AutomationActor,
    target: { kind: 'CONNECTION' | 'PARTICIPANT'; id: string },
    action: 'CREATED' | 'UPDATED' | 'SECRET_ROTATED',
    before: unknown,
    after: unknown,
  ) {
    return tx.automationAuditEvent.create({
      data: {
        tenantId: actor.tenantId,
        targetKind: target.kind,
        targetId: target.id,
        actorUserId: actor.userId,
        action,
        ...(before ? { before: before as Prisma.InputJsonObject } : {}),
        ...(after ? { after: after as Prisma.InputJsonObject } : {}),
        correlationId: randomUUID(),
      },
    });
  }

  /** Both lists; a Supervisor reads, only an Admin may change. */
  async list(actor: AutomationActor) {
    return this.tenant(actor.tenantId, async (tx) => {
      const role = await roleOf(tx, actor);
      const [connections, participants] = await Promise.all([
        tx.flowConnection.findMany({
          where: { tenantId: actor.tenantId },
          select: CONNECTION_SELECT,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }),
        this.participantViews(tx, actor.tenantId),
      ]);
      return {
        canEdit: role === 'ADMIN',
        secretsAvailable: this.box !== null,
        connections: connections.map(connectionView),
        participants,
      };
    });
  }

  private async participantViews(
    tx: Tx,
    tenantId: string,
    id?: string,
  ): Promise<ParticipantView[]> {
    const rows = await tx.automationParticipant.findMany({
      where: { tenantId, ...(id ? { id } : {}) },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const counts = rows.length
      ? await tx.automationSession.groupBy({
          by: ['participantId'],
          where: {
            tenantId,
            participantId: { in: rows.map((row) => row.id) },
            startedAt: { gte: firstOfMonth(this.now()) },
          },
          _count: { _all: true },
        })
      : [];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind as ParticipantView['kind'],
      connectionId: row.connectionId,
      script: (row.script as unknown as SimulatorScript | null) ?? null,
      dialNumber: row.dialNumber,
      redact: row.redact,
      monthlySessionLimit: row.monthlySessionLimit,
      sessionsThisMonth: counts.find((count) => count.participantId === row.id)?._count._all ?? 0,
      enabled: row.enabled,
      revision: row.revision,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  // ───────────────────────────── connections ─────────────────────────────

  /** Creates a connection and its secret; the secret is in this answer only. */
  async createConnection(actor: AutomationActor, body: unknown) {
    const input = record(body);
    const box = this.box;
    if (!box) throw new FlowError('STORAGE_UNAVAILABLE', { field: 'secret' });
    const name = parseName(input.name);
    const baseUrl = parseBaseUrl(input.baseUrl, this.options.allowPrivate);
    const timeoutMs =
      input.timeoutMs === undefined
        ? CONNECTION_TIMEOUT_MS.default
        : parseInteger(
            input.timeoutMs,
            'timeoutMs',
            CONNECTION_TIMEOUT_MS.min,
            CONNECTION_TIMEOUT_MS.max,
          );
    const id = randomUUID();
    const secret = newSecret();
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await requireAdmin(tx, actor);
        const row = await tx.flowConnection.create({
          data: {
            tenantId: actor.tenantId,
            id,
            name,
            baseUrl,
            timeoutMs,
            secretSealed: box.seal(secret, connectionSealContext(actor.tenantId, id)),
            secretHint: secret.slice(-4),
          },
          select: CONNECTION_SELECT,
        });
        const view = connectionView(row);
        await this.audit(tx, actor, { kind: 'CONNECTION', id }, 'CREATED', null, auditable(view));
        return { connection: view, secret };
      });
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }

  async updateConnection(actor: AutomationActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const input = record(body);
    const expected = parseRevision(input.expectedRevision);
    const changes: Prisma.FlowConnectionUpdateInput = {};
    if (input.name !== undefined) changes.name = parseName(input.name);
    if (input.baseUrl !== undefined)
      changes.baseUrl = parseBaseUrl(input.baseUrl, this.options.allowPrivate);
    if (input.timeoutMs !== undefined)
      changes.timeoutMs = parseInteger(
        input.timeoutMs,
        'timeoutMs',
        CONNECTION_TIMEOUT_MS.min,
        CONNECTION_TIMEOUT_MS.max,
      );
    if (input.enabled !== undefined) changes.enabled = parseBoolean(input.enabled, 'enabled');
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await requireAdmin(tx, actor);
        const current = await tx.flowConnection.findFirst({
          where: { tenantId: actor.tenantId, id },
          select: CONNECTION_SELECT,
        });
        if (!current) throw new FlowError('NOT_FOUND');
        if (current.revision !== expected) throw new FlowError('REVISION_CONFLICT');
        const updated = await tx.flowConnection.updateMany({
          where: { tenantId: actor.tenantId, id, revision: expected },
          data: { ...changes, revision: { increment: 1 }, updatedAt: this.now() } as never,
        });
        if (updated.count !== 1) throw new FlowError('REVISION_CONFLICT');
        const row = await tx.flowConnection.findFirstOrThrow({
          where: { tenantId: actor.tenantId, id },
          select: CONNECTION_SELECT,
        });
        const view = connectionView(row);
        await this.audit(
          tx,
          actor,
          { kind: 'CONNECTION', id },
          'UPDATED',
          auditable(connectionView(current)),
          auditable(view),
        );
        return { connection: view };
      });
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }

  /** Replaces the secret; the old one stops working at once. The new one is in this answer only. */
  async rotateSecret(actor: AutomationActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const expected = parseRevision(record(body).expectedRevision);
    const box = this.box;
    if (!box) throw new FlowError('STORAGE_UNAVAILABLE', { field: 'secret' });
    const secret = newSecret();
    return this.tenant(actor.tenantId, async (tx) => {
      await requireAdmin(tx, actor);
      const updated = await tx.flowConnection.updateMany({
        where: { tenantId: actor.tenantId, id, revision: expected },
        data: {
          secretSealed: box.seal(secret, connectionSealContext(actor.tenantId, id)),
          secretHint: secret.slice(-4),
          revision: { increment: 1 },
          updatedAt: this.now(),
        },
      });
      if (updated.count !== 1) {
        const exists = await tx.flowConnection.count({ where: { tenantId: actor.tenantId, id } });
        throw new FlowError(exists ? 'REVISION_CONFLICT' : 'NOT_FOUND');
      }
      const row = await tx.flowConnection.findFirstOrThrow({
        where: { tenantId: actor.tenantId, id },
        select: CONNECTION_SELECT,
      });
      const view = connectionView(row);
      await this.audit(tx, actor, { kind: 'CONNECTION', id }, 'SECRET_ROTATED', null, {
        secretHint: view.secretHint,
      });
      return { connection: view, secret };
    });
  }

  // ───────────────────────────── participants ─────────────────────────────

  private async parseParticipant(
    tx: Tx,
    tenantId: string,
    input: Record<string, unknown>,
    current: { kind: string; monthlySessionLimit: number | null } | null,
  ) {
    const data: {
      name?: string;
      kind?: string;
      connectionId?: string | null;
      script?: Prisma.InputJsonValue | typeof Prisma.DbNull;
      dialNumber?: string;
      redact?: string[];
      monthlySessionLimit?: number | null;
      enabled?: boolean;
    } = {};
    if (input.name !== undefined || !current) data.name = parseName(input.name);
    const kind = current?.kind ?? input.kind;
    if (!current) {
      if (!(PARTICIPANT_KINDS as readonly unknown[]).includes(kind)) throw invalid('kind');
      data.kind = kind as ParticipantKind;
    } else if (input.kind !== undefined && input.kind !== current.kind) throw invalid('kind');
    if (kind !== 'VOICE_SIP' && input.dialNumber !== undefined && input.dialNumber !== null)
      throw invalid('dialNumber');
    if (kind === 'SIMULATOR') {
      if (input.connectionId !== undefined && input.connectionId !== null)
        throw invalid('connectionId');
      if (input.script !== undefined || !current) {
        const parsed = parseSimulatorScript(input.script);
        if (!parsed.ok) throw invalid(`script.${parsed.path}`);
        data.script = parsed.script as unknown as Prisma.InputJsonValue;
      }
    } else {
      if (input.script !== undefined && input.script !== null) throw invalid('script');
      if (kind === 'VOICE_SIP') {
        if (input.dialNumber !== undefined || !current) {
          const number = typeof input.dialNumber === 'string' ? input.dialNumber.trim() : '';
          if (!OUTBOUND_EXTERNAL_NUMBER.test(number)) throw invalid('dialNumber');
          data.dialNumber = number;
        }
      }
      if (input.connectionId !== undefined || !current) {
        const connectionId = flowUuidOrInvalid(input.connectionId, 'connectionId');
        const exists = await tx.flowConnection.count({ where: { tenantId, id: connectionId } });
        if (!exists) throw invalid('connectionId');
        data.connectionId = connectionId;
      }
    }
    if (input.redact !== undefined) data.redact = parseRedact(input.redact);
    if (input.monthlySessionLimit !== undefined)
      data.monthlySessionLimit =
        input.monthlySessionLimit === null
          ? null
          : parseInteger(input.monthlySessionLimit, 'monthlySessionLimit', 1, SESSION_LIMIT_MAX);
    if (input.enabled !== undefined) data.enabled = parseBoolean(input.enabled, 'enabled');
    // #1365 every call through a voice bot is an outside call the tenant pays for, and callers decide how many: owner
    // decided 24 Dec 2026 that a voice bot always has a monthly limit
    if (
      kind === 'VOICE_SIP' &&
      (data.monthlySessionLimit !== undefined
        ? data.monthlySessionLimit
        : (current?.monthlySessionLimit ?? null)) === null
    )
      throw invalid('monthlySessionLimit');
    return data;
  }

  /** after the commit: a voice bot that is on can take calls without waiting for the worker's next look */
  private voiceBotNoted<T extends { participant: { kind: string; enabled: boolean } }>(
    tenantId: string,
    result: T,
  ): T {
    if (result.participant.kind === 'VOICE_SIP' && result.participant.enabled)
      this.options.onVoiceBot?.(tenantId);
    return result;
  }

  async createParticipant(actor: AutomationActor, body: unknown) {
    const input = record(body);
    const id = randomUUID();
    try {
      return this.voiceBotNoted(
        actor.tenantId,
        await this.tenant(actor.tenantId, async (tx) => {
          await requireAdmin(tx, actor);
          const data = await this.parseParticipant(tx, actor.tenantId, input, null);
          await tx.automationParticipant.create({
            data: {
              tenantId: actor.tenantId,
              id,
              name: data.name!,
              kind: data.kind!,
              ...(data.connectionId ? { connectionId: data.connectionId } : {}),
              ...(data.script !== undefined ? { script: data.script } : {}),
              ...(data.dialNumber ? { dialNumber: data.dialNumber } : {}),
              ...(data.redact ? { redact: data.redact } : {}),
              ...(data.monthlySessionLimit !== undefined
                ? { monthlySessionLimit: data.monthlySessionLimit }
                : {}),
              ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
            } as never,
          });
          const [view] = await this.participantViews(tx, actor.tenantId, id);
          await this.audit(
            tx,
            actor,
            { kind: 'PARTICIPANT', id },
            'CREATED',
            null,
            auditable(view),
          );
          return { participant: view! };
        }),
      );
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }

  async updateParticipant(actor: AutomationActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const input = record(body);
    const expected = parseRevision(input.expectedRevision);
    try {
      return this.voiceBotNoted(
        actor.tenantId,
        await this.tenant(actor.tenantId, async (tx) => {
          await requireAdmin(tx, actor);
          const [current] = await this.participantViews(tx, actor.tenantId, id);
          if (!current) throw new FlowError('NOT_FOUND');
          if (current.revision !== expected) throw new FlowError('REVISION_CONFLICT');
          const data = await this.parseParticipant(tx, actor.tenantId, input, current);
          const updated = await tx.automationParticipant.updateMany({
            where: { tenantId: actor.tenantId, id, revision: expected },
            data: { ...data, revision: { increment: 1 }, updatedAt: this.now() } as never,
          });
          if (updated.count !== 1) throw new FlowError('REVISION_CONFLICT');
          const [view] = await this.participantViews(tx, actor.tenantId, id);
          await this.audit(
            tx,
            actor,
            { kind: 'PARTICIPANT', id },
            'UPDATED',
            auditable(current),
            auditable(view),
          );
          return { participant: view! };
        }),
      );
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }
}

function flowUuidOrInvalid(value: unknown, field: string): string {
  try {
    return flowUuid(value, field);
  } catch {
    throw invalid(field);
  }
}

/** what an audit row keeps of a view: settings, never counters or secrets */
function auditable(view: object | undefined): Record<string, unknown> | null {
  if (!view) return null;
  const {
    updatedAt: _updatedAt,
    sessionsThisMonth: _count,
    ...rest
  } = view as Record<string, unknown>;
  return rest;
}
