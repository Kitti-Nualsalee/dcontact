/**
 * #1086 — outbound preview dialing, round one (ADR-011 item 6, docs/outbound-campaign.md O1).
 *
 * A Supervisor (their own team) or an Admin (any team) builds a campaign of existing customers; an Agent of the
 * owner team takes the next record, sees the customer before calling, and either calls or skips. Every call asks
 * Contact Governance first (the decider is passed in by apps/api, as for callbacks, CG4-REG02) and goes through the
 * managed voice path of agent callbacks (#1061): the Agent's D-Phone rings, then the customer's internal number.
 *
 * Who may do what is read from the database on every call (role, active account, current team). The timeline never
 * holds the phone number or the customer's name.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { dialableNumber } from './agent-callbacks.js';
import {
  PREVIEW_ADD_MAX,
  PREVIEW_HOLD_MS,
  PREVIEW_NAME_MAX,
  PREVIEW_PURPOSES,
  SKIP_REASONS,
  PreviewRuleError,
  afterAttempt,
  canMoveCampaign,
  parseSettings,
  windowOpen,
  type CampaignSettings,
  type PreviewCampaignStatus,
  type PreviewRecordStatus,
  type SkipReason,
} from './preview-rules.js';

type Tx = Prisma.TransactionClient;

export type PreviewErrorCode =
  | 'INVALID_INPUT'
  | 'FORBIDDEN'
  | 'TEAM_REQUIRED'
  | 'CAMPAIGN_NOT_FOUND'
  | 'RECORD_NOT_FOUND'
  | 'QUEUE_NOT_VOICE'
  | 'CONTACT_NOT_FOUND'
  | 'CAMPAIGN_NOT_EDITABLE'
  | 'STATUS_NOT_ALLOWED'
  | 'NOT_HELD'
  | 'NUMBER_NOT_FOUND'
  | 'NUMBER_NOT_DIALABLE'
  | 'NO_WORK_SESSION'
  | 'AGENT_NOT_AVAILABLE'
  | 'VOICE_NOT_READY'
  | 'VERSION_CONFLICT';

const KIND: Record<PreviewErrorCode, 'INVALID' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT'> = {
  INVALID_INPUT: 'INVALID',
  FORBIDDEN: 'FORBIDDEN',
  TEAM_REQUIRED: 'FORBIDDEN',
  CAMPAIGN_NOT_FOUND: 'NOT_FOUND',
  RECORD_NOT_FOUND: 'NOT_FOUND',
  QUEUE_NOT_VOICE: 'INVALID',
  CONTACT_NOT_FOUND: 'INVALID',
  CAMPAIGN_NOT_EDITABLE: 'CONFLICT',
  STATUS_NOT_ALLOWED: 'CONFLICT',
  NOT_HELD: 'CONFLICT',
  NUMBER_NOT_FOUND: 'INVALID',
  NUMBER_NOT_DIALABLE: 'INVALID',
  NO_WORK_SESSION: 'CONFLICT',
  AGENT_NOT_AVAILABLE: 'CONFLICT',
  VOICE_NOT_READY: 'CONFLICT',
  VERSION_CONFLICT: 'CONFLICT',
};

export class PreviewError extends Error {
  readonly kind: 'INVALID' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT';

  constructor(
    readonly code: PreviewErrorCode,
    readonly field?: string,
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = 'PreviewError';
    this.kind = KIND[code];
  }
}

export interface PreviewActor {
  tenantId: string;
  userId: string;
}

/** what Contact Governance is asked before a preview call; apps/api turns it into `authorizeAndReserve` */
export interface PreviewDecisionRequest {
  recordId: string;
  campaignId: string;
  contactId: string;
  identityId: string;
  purpose: string;
}

export interface PreviewDecision {
  decision: 'ALLOW' | 'BLOCK' | 'DEFER' | 'REVIEW';
  decisionId: string;
  reasonCode: string;
  nextEligibleAt?: string;
  reservationId?: string;
}

export type PreviewDecider = (request: PreviewDecisionRequest) => Promise<PreviewDecision>;

/** places the call on the managed voice runtime inside the record's transaction (apps/api wires the router) */
export interface PreviewCallPort {
  start(
    transaction: Tx,
    input: {
      tenantId: string;
      queueId: string;
      agentId: string;
      contactId: string;
      destination: string;
      campaignId: string;
      recordId: string;
    },
  ): Promise<{ interactionId: string }>;
}

/** confirms (placed) or gives back a Governance reservation once an attempt settles */
export type SettleReservation = (reservationId: string, placed: boolean) => Promise<void>;

export interface CampaignView extends CampaignSettings {
  id: string;
  ownerTeamId: string;
  queueId: string;
  status: PreviewCampaignStatus;
  version: number;
  counts: Record<PreviewRecordStatus, number>;
}

export interface RecordView {
  id: string;
  campaignId: string;
  contactId: string;
  status: PreviewRecordStatus;
  attempts: number;
  nextAttemptAt: string | null;
  heldByUserId: string | null;
  lastReasonCode: string | null;
  lastDisposition: string | null;
  version: number;
}

/** what an Agent sees of the record they hold; names and numbers are filtered by apps/api (Customer 360 access) */
export interface HeldRecordView extends RecordView {
  campaign: { id: string; name: string; purpose: string; maxAttempts: number };
  contactName: string | null;
  numbers: { identityId: string; value: string; dialable: boolean }[];
  heldUntil: string | null;
  interactionId: string | null;
}

export interface PreviewOptions {
  /** an Admin picks any team; a Supervisor only has their own */
  role: 'ADMIN' | 'SUPERVISOR';
  teams: { id: string; name: string; queues: { id: string; name: string }[] }[];
  purposes: string[];
  limits: { addMax: number; nameMax: number };
}

export type PreviewDialResult =
  | { status: 'DIALING'; record: RecordView; interactionId: string }
  | { status: 'DEFERRED'; record: RecordView; reasonCode: string; nextAttemptAt: string }
  | { status: 'BLOCKED'; record: RecordView; reasonCode: string }
  | { status: 'REVIEW'; record: RecordView; reasonCode: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: PreviewRecordStatus[] = [
  'READY',
  'HELD',
  'DIALING',
  'CONNECTED',
  'DONE',
  'EXHAUSTED',
  'SUPPRESSED',
];

function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value))
    throw new PreviewError('INVALID_INPUT', field);
  return value.toLowerCase();
}

function version(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    throw new PreviewError('INVALID_INPUT', 'expectedVersion');
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PreviewError('INVALID_INPUT', 'body');
  return value as Record<string, unknown>;
}

function settings(input: Record<string, unknown>): CampaignSettings {
  try {
    return parseSettings(input);
  } catch (error) {
    if (error instanceof PreviewRuleError) throw new PreviewError('INVALID_INPUT', error.field);
    throw error;
  }
}

type CampaignRow = Awaited<ReturnType<Tx['obPreviewCampaign']['findFirstOrThrow']>>;
type RecordRow = Awaited<ReturnType<Tx['obPreviewRecord']['findFirstOrThrow']>>;

function recordView(row: RecordRow): RecordView {
  return {
    id: row.id,
    campaignId: row.campaignId,
    contactId: row.contactId,
    status: row.status as PreviewRecordStatus,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    heldByUserId: row.heldByUserId,
    lastReasonCode: row.lastReasonCode,
    lastDisposition: row.lastDisposition,
    version: row.version,
  };
}

/** who may manage which team's campaigns: an Admin every team, a Supervisor their own */
interface Manager {
  tenantId: string;
  userId: string;
  teamId?: string;
}

export class PreviewCampaigns {
  constructor(
    private readonly database: PrismaClient,
    private readonly deps: { calls?: PreviewCallPort; now?: () => Date } = {},
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private run<T>(actor: PreviewActor, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, work, { timeout: 20_000 });
  }

  private async manager(tx: Tx, actor: PreviewActor): Promise<Manager> {
    const me = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, isActive: true, teamId: true },
    });
    if (!me?.isActive) throw new PreviewError('FORBIDDEN');
    if (me.role === 'ADMIN') return { ...actor };
    if (me.role === 'SUPERVISOR') {
      if (!me.teamId) throw new PreviewError('TEAM_REQUIRED');
      return { ...actor, teamId: me.teamId };
    }
    throw new PreviewError('FORBIDDEN');
  }

  private async agentTeam(tx: Tx, actor: PreviewActor): Promise<string> {
    const me = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, isActive: true, teamId: true },
    });
    if (!me?.isActive || me.role !== 'AGENT') throw new PreviewError('FORBIDDEN');
    if (!me.teamId) throw new PreviewError('TEAM_REQUIRED');
    return me.teamId;
  }

  /** a campaign the manager may see; outside their team it does not exist for them */
  private async managed(tx: Tx, manager: Manager, campaignId: string, lock = false) {
    if (lock)
      await tx.$queryRaw`SELECT id FROM ob_preview_campaigns WHERE id = ${campaignId}::uuid FOR UPDATE`;
    const row = await tx.obPreviewCampaign.findUnique({ where: { id: campaignId } });
    if (!row || (manager.teamId && row.ownerTeamId !== manager.teamId))
      throw new PreviewError('CAMPAIGN_NOT_FOUND');
    return row;
  }

  private async counts(tx: Tx, campaignIds: string[]) {
    const rows = await tx.obPreviewRecord.groupBy({
      by: ['campaignId', 'status'],
      where: { campaignId: { in: campaignIds } },
      _count: { _all: true },
    });
    const empty = () =>
      Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<
        PreviewRecordStatus,
        number
      >;
    const byCampaign = new Map<string, Record<PreviewRecordStatus, number>>();
    for (const row of rows) {
      const counts = byCampaign.get(row.campaignId) ?? empty();
      counts[row.status as PreviewRecordStatus] = row._count._all;
      byCampaign.set(row.campaignId, counts);
    }
    return (id: string) => byCampaign.get(id) ?? empty();
  }

  private campaignView(
    row: CampaignRow,
    counts: Record<PreviewRecordStatus, number>,
  ): CampaignView {
    return {
      id: row.id,
      name: row.name,
      ownerTeamId: row.ownerTeamId,
      queueId: row.queueId,
      purpose: row.purpose as CampaignView['purpose'],
      windowDays: row.windowDays,
      windowFrom: row.windowFrom,
      windowTo: row.windowTo,
      timezone: row.timezone,
      maxAttempts: row.maxAttempts,
      minGapMinutes: row.minGapMinutes,
      status: row.status as PreviewCampaignStatus,
      version: row.version,
      counts,
    };
  }

  /** a managed voice queue of the owner team (the call runs on it like an inbound call of that queue) */
  private async voiceQueue(tx: Tx, queueId: string, teamId: string): Promise<void> {
    const [row] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT q.id FROM queues q
        JOIN voice_managed_queue_policies p ON p.tenant_id = q.tenant_id AND p.queue_id = q.id
       WHERE q.id = ${queueId}::uuid AND q.is_active AND q.team_id = ${teamId}::uuid`);
    if (!row) throw new PreviewError('QUEUE_NOT_VOICE', 'queueId');
  }

  private async event(
    tx: Tx,
    tenantId: string,
    recordId: string,
    kind: string,
    extra: {
      actorUserId?: string;
      reasonCode?: string;
      interactionId?: string;
      decisionId?: string;
    } = {},
  ) {
    await tx.obPreviewEvent.create({
      data: { id: randomUUID(), tenantId, recordId, kind, ...extra },
    });
  }

  // ───────────────────────────── campaigns (Supervisor / Admin) ─────────────────────────────

  /** the teams the manager may run campaigns for, each with its managed voice queues */
  options(actor: PreviewActor): Promise<PreviewOptions> {
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const teams = await tx.team.findMany({
        where: { isActive: true, ...(manager.teamId ? { id: manager.teamId } : {}) },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true },
      });
      const queues = teams.length
        ? await tx.$queryRaw<{ id: string; name: string; team_id: string }[]>(Prisma.sql`
            SELECT q.id, q.name, q.team_id FROM queues q
              JOIN voice_managed_queue_policies p ON p.tenant_id = q.tenant_id AND p.queue_id = q.id
             WHERE q.is_active
               AND q.team_id IN (${Prisma.join(teams.map((team) => Prisma.sql`${team.id}::uuid`))})
             ORDER BY q.name, q.id`)
        : [];
      return {
        role: manager.teamId ? 'SUPERVISOR' : 'ADMIN',
        teams: teams.map((team) => ({
          id: team.id,
          name: team.name,
          queues: queues
            .filter((queue) => queue.team_id === team.id)
            .map((queue) => ({ id: queue.id, name: queue.name })),
        })),
        purposes: [...PREVIEW_PURPOSES],
        limits: { addMax: PREVIEW_ADD_MAX, nameMax: PREVIEW_NAME_MAX },
      };
    });
  }

  listCampaigns(actor: PreviewActor): Promise<CampaignView[]> {
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const rows = await tx.obPreviewCampaign.findMany({
        where: manager.teamId ? { ownerTeamId: manager.teamId } : {},
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: 200,
      });
      const counts = await this.counts(
        tx,
        rows.map((row) => row.id),
      );
      return rows.map((row) => this.campaignView(row, counts(row.id)));
    });
  }

  async createCampaign(actor: PreviewActor, input: unknown): Promise<CampaignView> {
    const body = record(input);
    const values = settings(body);
    const queueId = uuid(body.queueId, 'queueId');
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const ownerTeamId = manager.teamId ?? uuid(body.ownerTeamId, 'ownerTeamId');
      if (manager.teamId && body.ownerTeamId !== undefined && body.ownerTeamId !== manager.teamId)
        throw new PreviewError('FORBIDDEN', 'ownerTeamId');
      await this.voiceQueue(tx, queueId, ownerTeamId);
      const row = await tx.obPreviewCampaign.create({
        data: {
          id: randomUUID(),
          tenantId: actor.tenantId,
          ownerTeamId,
          queueId,
          ...values,
          createdByUserId: actor.userId,
        },
      });
      return this.campaignView(row, (await this.counts(tx, [row.id]))(row.id));
    });
  }

  /** settings change while the campaign is not running */
  async updateCampaign(actor: PreviewActor, id: string, input: unknown): Promise<CampaignView> {
    const campaignId = uuid(id, 'campaignId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const values = settings(body);
    const queueId = uuid(body.queueId, 'queueId');
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const current = await this.managed(tx, manager, campaignId, true);
      if (current.version !== expected) throw new PreviewError('VERSION_CONFLICT');
      if (!['DRAFT', 'PAUSED'].includes(current.status))
        throw new PreviewError('CAMPAIGN_NOT_EDITABLE');
      await this.voiceQueue(tx, queueId, current.ownerTeamId);
      const row = await tx.obPreviewCampaign.update({
        where: { id: campaignId },
        data: { ...values, queueId, version: { increment: 1 }, updatedAt: this.now() },
      });
      return this.campaignView(row, (await this.counts(tx, [row.id]))(row.id));
    });
  }

  async setStatus(actor: PreviewActor, id: string, input: unknown): Promise<CampaignView> {
    const campaignId = uuid(id, 'campaignId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const to = body.status as PreviewCampaignStatus;
    if (!['RUNNING', 'PAUSED', 'COMPLETED'].includes(to))
      throw new PreviewError('INVALID_INPUT', 'status');
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const current = await this.managed(tx, manager, campaignId, true);
      if (current.version !== expected) throw new PreviewError('VERSION_CONFLICT');
      if (!canMoveCampaign(current.status as PreviewCampaignStatus, to))
        throw new PreviewError('STATUS_NOT_ALLOWED', 'status');
      const row = await tx.obPreviewCampaign.update({
        where: { id: campaignId },
        data: { status: to, version: { increment: 1 }, updatedAt: this.now() },
      });
      return this.campaignView(row, (await this.counts(tx, [row.id]))(row.id));
    });
  }

  /** adds existing customers; a customer already in the campaign is left as it is */
  async addContacts(
    actor: PreviewActor,
    id: string,
    input: unknown,
  ): Promise<{ added: number; alreadyIn: number }> {
    const campaignId = uuid(id, 'campaignId');
    const body = record(input);
    if (
      !Array.isArray(body.contactIds) ||
      !body.contactIds.length ||
      body.contactIds.length > PREVIEW_ADD_MAX
    )
      throw new PreviewError('INVALID_INPUT', 'contactIds');
    const contactIds = [
      ...new Set(body.contactIds.map((value, index) => uuid(value, `contactIds.${index}`))),
    ];
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const campaign = await this.managed(tx, manager, campaignId, true);
      if (campaign.status === 'COMPLETED') throw new PreviewError('CAMPAIGN_NOT_EDITABLE');
      const found = await tx.contact.findMany({
        where: { id: { in: contactIds } },
        select: { id: true },
      });
      if (found.length !== contactIds.length)
        throw new PreviewError('CONTACT_NOT_FOUND', 'contactIds');
      const existing = new Set(
        (
          await tx.obPreviewRecord.findMany({
            where: { campaignId, contactId: { in: contactIds } },
            select: { contactId: true },
          })
        ).map((row) => row.contactId),
      );
      const fresh = contactIds.filter((contactId) => !existing.has(contactId));
      for (const contactId of fresh) {
        const row = await tx.obPreviewRecord.create({
          data: { id: randomUUID(), tenantId: actor.tenantId, campaignId, contactId },
        });
        await this.event(tx, actor.tenantId, row.id, 'ADDED', { actorUserId: actor.userId });
      }
      return { added: fresh.length, alreadyIn: existing.size };
    });
  }

  async listRecords(
    actor: PreviewActor,
    id: string,
    statusFilter?: string,
  ): Promise<{ campaign: { id: string; ownerTeamId: string }; records: RecordView[] }> {
    const campaignId = uuid(id, 'campaignId');
    if (statusFilter !== undefined && !STATUSES.includes(statusFilter as PreviewRecordStatus))
      throw new PreviewError('INVALID_INPUT', 'status');
    return this.run(actor, async (tx) => {
      const manager = await this.manager(tx, actor);
      const campaign = await this.managed(tx, manager, campaignId);
      const rows = await tx.obPreviewRecord.findMany({
        where: { campaignId, ...(statusFilter ? { status: statusFilter } : {}) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 500,
      });
      return {
        campaign: { id: campaign.id, ownerTeamId: campaign.ownerTeamId },
        records: rows.map(recordView),
      };
    });
  }

  // ───────────────────────────── the Agent's work ─────────────────────────────

  /** the record the Agent holds now, if any */
  held(actor: PreviewActor): Promise<HeldRecordView | null> {
    return this.run(actor, async (tx) => {
      await this.agentTeam(tx, actor);
      const row = await tx.obPreviewRecord.findFirst({
        where: { heldByUserId: actor.userId, status: { in: ['HELD', 'DIALING', 'CONNECTED'] } },
      });
      return row ? this.heldView(tx, row) : null;
    });
  }

  /**
   * Hands the Agent the next record of a running campaign of their team whose window is open: due records first,
   * due retries first, then fresh records oldest first. An Agent holds one record at a time; asking again
   * returns the one they hold.
   */
  next(actor: PreviewActor): Promise<HeldRecordView | null> {
    return this.run(actor, async (tx) => {
      const teamId = await this.agentTeam(tx, actor);
      const holding = await tx.obPreviewRecord.findFirst({
        where: { heldByUserId: actor.userId, status: { in: ['HELD', 'DIALING', 'CONNECTED'] } },
      });
      if (holding) return this.heldView(tx, holding);
      const now = this.now();
      const campaigns = (
        await tx.obPreviewCampaign.findMany({
          where: { ownerTeamId: teamId, status: 'RUNNING' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).filter((campaign) => windowOpen(campaign, now));
      if (!campaigns.length) return null;
      // skip records another Agent is taking at this moment instead of waiting for them
      const [picked] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT r.id FROM ob_preview_records r
         WHERE r.campaign_id IN (${Prisma.join(campaigns.map((campaign) => Prisma.sql`${campaign.id}::uuid`))})
           AND r.status = 'READY' AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= ${now})
         ORDER BY r.next_attempt_at ASC NULLS LAST, r.created_at, r.id
         LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!picked) return null;
      const row = await tx.obPreviewRecord.update({
        where: { id: picked.id },
        data: {
          status: 'HELD',
          heldByUserId: actor.userId,
          heldUntil: new Date(now.getTime() + PREVIEW_HOLD_MS),
          version: { increment: 1 },
          updatedAt: now,
        },
      });
      await this.event(tx, actor.tenantId, row.id, 'HELD', { actorUserId: actor.userId });
      return this.heldView(tx, row);
    });
  }

  private async heldView(tx: Tx, row: RecordRow): Promise<HeldRecordView> {
    const campaign = await tx.obPreviewCampaign.findUniqueOrThrow({
      where: { id: row.campaignId },
    });
    const contact = await tx.contact.findUnique({
      where: { id: row.contactId },
      select: { displayName: true },
    });
    const identities = await tx.contactIdentity.findMany({
      where: { contactId: row.contactId, type: 'PHONE' },
      orderBy: [{ value: 'asc' }, { id: 'asc' }],
      select: { id: true, value: true },
    });
    return {
      ...recordView(row),
      campaign: {
        id: campaign.id,
        name: campaign.name,
        purpose: campaign.purpose,
        maxAttempts: campaign.maxAttempts,
      },
      contactName: contact?.displayName ?? null,
      numbers: identities.map((identity) => ({
        identityId: identity.id,
        value: identity.value,
        dialable: dialableNumber(identity.value) !== null,
      })),
      heldUntil: row.heldUntil?.toISOString() ?? null,
      interactionId: row.attemptInteractionId,
    };
  }

  /** the record the Agent holds, locked, at the expected version */
  private async mine(tx: Tx, actor: PreviewActor, id: string, expected: number, status: string[]) {
    await tx.$queryRaw`SELECT id FROM ob_preview_records WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.obPreviewRecord.findUnique({ where: { id } });
    if (!row || row.heldByUserId !== actor.userId) throw new PreviewError('RECORD_NOT_FOUND');
    if (row.version !== expected) throw new PreviewError('VERSION_CONFLICT');
    if (!status.includes(row.status)) throw new PreviewError('NOT_HELD');
    return row;
  }

  /** gives the record back untouched (it can be taken again at once) */
  async release(actor: PreviewActor, id: string, input: unknown): Promise<RecordView> {
    const recordId = uuid(id, 'recordId');
    const expected = version(record(input).expectedVersion);
    return this.run(actor, async (tx) => {
      await this.agentTeam(tx, actor);
      await this.mine(tx, actor, recordId, expected, ['HELD']);
      const row = await tx.obPreviewRecord.update({
        where: { id: recordId },
        data: {
          status: 'READY',
          heldByUserId: null,
          heldUntil: null,
          version: { increment: 1 },
          updatedAt: this.now(),
        },
      });
      await this.event(tx, actor.tenantId, recordId, 'RELEASED', { actorUserId: actor.userId });
      return recordView(row);
    });
  }

  /** skips with a reason: the record comes back after the campaign's gap; no attempt is used */
  async skip(actor: PreviewActor, id: string, input: unknown): Promise<RecordView> {
    const recordId = uuid(id, 'recordId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    if (!SKIP_REASONS.includes(body.reasonCode as SkipReason))
      throw new PreviewError('INVALID_INPUT', 'reasonCode');
    const reason = body.reasonCode as SkipReason;
    return this.run(actor, async (tx) => {
      await this.agentTeam(tx, actor);
      const current = await this.mine(tx, actor, recordId, expected, ['HELD']);
      const campaign = await tx.obPreviewCampaign.findUniqueOrThrow({
        where: { id: current.campaignId },
      });
      const now = this.now();
      const next = afterAttempt({ kind: 'SKIPPED', reason }, current, campaign, now);
      const row = await tx.obPreviewRecord.update({
        where: { id: recordId },
        data: {
          status: next.status,
          nextAttemptAt: next.nextAttemptAt,
          heldByUserId: null,
          heldUntil: null,
          lastReasonCode: reason,
          version: { increment: 1 },
          updatedAt: now,
        },
      });
      await this.event(tx, actor.tenantId, recordId, 'SKIPPED', {
        actorUserId: actor.userId,
        reasonCode: reason,
      });
      return recordView(row);
    });
  }

  /**
   * Calls the customer of the record the Agent holds: Contact Governance decides first (purpose of the campaign,
   * channel VOICE); only ALLOW places the call. The reservation is confirmed or given back by `maintain`.
   */
  async dial(
    actor: PreviewActor,
    id: string,
    input: unknown,
    decide: PreviewDecider,
    settle: SettleReservation,
  ): Promise<PreviewDialResult> {
    const recordId = uuid(id, 'recordId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const identityId = uuid(body.identityId, 'identityId');
    const calls = this.deps.calls;
    if (!calls) throw new PreviewError('VOICE_NOT_READY');

    const target = await this.run(actor, async (tx) => {
      await this.agentTeam(tx, actor);
      const row = await this.mine(tx, actor, recordId, expected, ['HELD']);
      await this.requireWorkSession(tx, actor);
      await this.destination(tx, row.contactId, identityId);
      const campaign = await tx.obPreviewCampaign.findUniqueOrThrow({
        where: { id: row.campaignId },
      });
      if (campaign.status !== 'RUNNING' || !windowOpen(campaign, this.now()))
        throw new PreviewError('STATUS_NOT_ALLOWED', 'campaign');
      return { row, campaign };
    });

    const outcome = await decide({
      recordId,
      campaignId: target.campaign.id,
      contactId: target.row.contactId,
      identityId,
      purpose: target.campaign.purpose,
    });

    if (outcome.decision !== 'ALLOW') {
      if (outcome.reservationId) await settle(outcome.reservationId, false);
      return this.run(actor, async (tx) => {
        const row = await this.mine(tx, actor, recordId, expected, ['HELD']);
        const now = this.now();
        const release = { heldByUserId: null, heldUntil: null, lastReasonCode: outcome.reasonCode };
        if (outcome.decision === 'BLOCK') {
          const updated = await tx.obPreviewRecord.update({
            where: { id: recordId },
            data: { ...release, status: 'SUPPRESSED', version: { increment: 1 }, updatedAt: now },
          });
          await this.event(tx, actor.tenantId, recordId, 'BLOCKED', {
            actorUserId: actor.userId,
            reasonCode: outcome.reasonCode,
            decisionId: outcome.decisionId,
          });
          return {
            status: 'BLOCKED' as const,
            record: recordView(updated),
            reasonCode: outcome.reasonCode,
          };
        }
        // DEFER: when Governance can tell; REVIEW or no time: try again in an hour
        const given = outcome.nextEligibleAt ? Date.parse(outcome.nextEligibleAt) : NaN;
        const nextAttemptAt = new Date(
          outcome.decision === 'DEFER' && Number.isFinite(given)
            ? Math.max(given, now.getTime())
            : now.getTime() + 60 * 60_000,
        );
        const updated = await tx.obPreviewRecord.update({
          where: { id: recordId },
          data: {
            ...release,
            status: 'READY',
            nextAttemptAt,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        await this.event(
          tx,
          actor.tenantId,
          recordId,
          outcome.decision === 'DEFER' ? 'DEFERRED' : 'REVIEW',
          {
            actorUserId: actor.userId,
            reasonCode: outcome.reasonCode,
            decisionId: outcome.decisionId,
          },
        );
        return outcome.decision === 'DEFER'
          ? {
              status: 'DEFERRED' as const,
              record: recordView(updated),
              reasonCode: outcome.reasonCode,
              nextAttemptAt: nextAttemptAt.toISOString(),
            }
          : {
              status: 'REVIEW' as const,
              record: recordView(updated),
              reasonCode: outcome.reasonCode,
            };
      });
    }

    try {
      return await this.run(actor, async (tx) => {
        const row = await this.mine(tx, actor, recordId, expected, ['HELD']);
        // checked again where the call is placed: the Work Session may have ended meanwhile
        await this.requireWorkSession(tx, actor);
        const destination = await this.destination(tx, row.contactId, identityId);
        const call = await calls.start(tx, {
          tenantId: actor.tenantId,
          queueId: target.campaign.queueId,
          agentId: actor.userId,
          contactId: row.contactId,
          destination,
          campaignId: target.campaign.id,
          recordId,
        });
        const updated = await tx.obPreviewRecord.update({
          where: { id: recordId },
          data: {
            status: 'DIALING',
            identityId,
            attempts: { increment: 1 },
            attemptInteractionId: call.interactionId,
            attemptReservationId: outcome.reservationId ?? null,
            heldUntil: null,
            lastReasonCode: null,
            version: { increment: 1 },
            updatedAt: this.now(),
          },
        });
        await this.event(tx, actor.tenantId, recordId, 'DIAL_STARTED', {
          actorUserId: actor.userId,
          interactionId: call.interactionId,
          decisionId: outcome.decisionId,
        });
        return {
          status: 'DIALING' as const,
          record: recordView(updated),
          interactionId: call.interactionId,
        };
      });
    } catch (error) {
      // nothing was placed: give the permission back at once
      if (outcome.reservationId) await settle(outcome.reservationId, false).catch(() => undefined);
      throw error;
    }
  }

  private async requireWorkSession(tx: Tx, actor: PreviewActor): Promise<void> {
    const session = await tx.agentWorkSessionLease.findFirst({
      where: { userId: actor.userId, releasedAt: null, expiresAt: { gt: this.now() } },
      select: { id: true },
    });
    if (!session) throw new PreviewError('NO_WORK_SESSION');
  }

  private async destination(tx: Tx, contactId: string, identityId: string): Promise<string> {
    const identity = await tx.contactIdentity.findFirst({
      where: { id: identityId, contactId, type: 'PHONE' },
      select: { value: true },
    });
    if (!identity) throw new PreviewError('NUMBER_NOT_FOUND', 'identityId');
    const number = dialableNumber(identity.value);
    if (!number) throw new PreviewError('NUMBER_NOT_DIALABLE', 'identityId');
    return number;
  }

  // ───────────────────────────── the background round (apps/api) ─────────────────────────────

  /**
   * One tenant's round: gives back holds that ran out, settles calls that ended before or after being answered,
   * and closes or reschedules answered calls once the Agent recorded the result.
   */
  maintain(tenantId: string, settle: SettleReservation): Promise<{ changed: number }> {
    const actor = { tenantId, userId: '' };
    return this.run(actor, async (tx) => {
      const now = this.now();
      let changed = 0;
      const expired = await tx.obPreviewRecord.findMany({
        where: { status: 'HELD', heldUntil: { lte: now } },
        select: { id: true },
      });
      for (const row of expired) {
        await tx.obPreviewRecord.update({
          where: { id: row.id },
          data: {
            status: 'READY',
            heldByUserId: null,
            heldUntil: null,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        await this.event(tx, tenantId, row.id, 'HOLD_EXPIRED');
        changed += 1;
      }

      const open = await tx.obPreviewRecord.findMany({
        where: { status: { in: ['DIALING', 'CONNECTED'] }, attemptInteractionId: { not: null } },
      });
      if (!open.length) return { changed };
      const interactions = new Map(
        (
          await tx.interaction.findMany({
            where: { id: { in: open.map((row) => row.attemptInteractionId!) } },
            select: { id: true, state: true, answeredAt: true },
          })
        ).map((row) => [row.id, row]),
      );
      const results = new Map(
        (
          await tx.interactionWrapupResult.findMany({
            where: { interactionId: { in: open.map((row) => row.attemptInteractionId!) } },
            select: { interactionId: true, disposition: true },
          })
        ).map((row) => [row.interactionId, row.disposition]),
      );
      const campaigns = new Map(
        (
          await tx.obPreviewCampaign.findMany({
            where: { id: { in: [...new Set(open.map((row) => row.campaignId))] } },
          })
        ).map((row) => [row.id, row]),
      );
      for (const row of open) {
        const call = interactions.get(row.attemptInteractionId!);
        if (!call) continue;
        const campaign = campaigns.get(row.campaignId)!;
        if (row.status === 'DIALING') {
          if (['QUEUED', 'ASSIGNED'].includes(call.state)) continue;
          if (call.answeredAt) {
            if (row.attemptReservationId) await settle(row.attemptReservationId, true);
            await tx.obPreviewRecord.update({
              where: { id: row.id },
              data: { status: 'CONNECTED', version: { increment: 1 }, updatedAt: now },
            });
            await this.event(tx, tenantId, row.id, 'CONNECTED', { interactionId: call.id });
            changed += 1;
            continue;
          }
          if (row.attemptReservationId) await settle(row.attemptReservationId, false);
          const next = afterAttempt({ kind: 'NOT_CONNECTED' }, row, campaign, now);
          await tx.obPreviewRecord.update({
            where: { id: row.id },
            data: {
              status: next.status,
              nextAttemptAt: next.nextAttemptAt,
              heldByUserId: null,
              heldUntil: null,
              attemptReservationId: null,
              lastReasonCode: 'NOT_CONNECTED',
              version: { increment: 1 },
              updatedAt: now,
            },
          });
          await this.event(tx, tenantId, row.id, 'NOT_CONNECTED', { interactionId: call.id });
          if (next.status === 'EXHAUSTED') await this.event(tx, tenantId, row.id, 'EXHAUSTED');
          changed += 1;
          continue;
        }
        const disposition = results.get(call.id);
        if (!disposition) continue;
        const next = afterAttempt({ kind: 'CONNECTED_WRAPPED', disposition }, row, campaign, now);
        await tx.obPreviewRecord.update({
          where: { id: row.id },
          data: {
            status: next.status,
            nextAttemptAt: next.nextAttemptAt,
            heldByUserId: null,
            heldUntil: null,
            attemptReservationId: null,
            lastDisposition: disposition,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        await this.event(
          tx,
          tenantId,
          row.id,
          next.status === 'DONE'
            ? 'COMPLETED'
            : next.status === 'EXHAUSTED'
              ? 'EXHAUSTED'
              : 'RETRY_SCHEDULED',
          { interactionId: call.id, reasonCode: disposition },
        );
        changed += 1;
      }
      return { changed };
    });
  }
}
