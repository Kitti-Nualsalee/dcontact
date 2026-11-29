/**
 * #1073 — WFM W1, round one: sites, labor rule sets, shift templates, hand-made schedules and publish.
 *
 * `apps/api` calls this class in-process and decides who may call what (planning is for admins, `myShifts` is
 * for the signed-in user). Every statement runs inside the tenant transaction, so RLS is the last line of
 * tenant isolation here as everywhere else.
 *
 * A schedule is edited as wall clock assignments, one shift per agent per site-local date. Publishing checks
 * the hard rules against everything the agents already have published elsewhere and, only when nothing is
 * broken, rewrites the UTC shifts agents see (ADR-008 item 4). The router never reads any of this (item 3).
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  ACTIVITY_CODE,
  BUILT_IN_ACTIVITY_TYPES,
  SCHEDULE_MAX_DAYS,
  SHIFT_MAX_MINUTES,
  SHIFT_MIN_MINUTES,
  TEMPLATE_CODE,
  WfmRuleError,
  contextRange,
  findViolations,
  parseLaborRules,
  parseSegments,
  planShift,
  timeOffViolations,
  type ActivityType,
  type LaborRules,
  type PlannedShift,
  type ShiftSegment,
  type Violation,
} from './wfm-rules.js';
import { spanInstants, type TimeOffSpan } from './wfm-time-off-rules.js';
import {
  addDays,
  dayNumber,
  isIanaTimezone,
  isLocalDate,
  isLocalTime,
  minutesOfLocalTime,
  wallClockToUtc,
} from './wfm-time.js';

export type WfmErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_LABOR_RULES'
  | 'INVALID_SEGMENTS'
  | 'SITE_NOT_FOUND'
  | 'LABOR_RULE_SET_NOT_FOUND'
  | 'TEMPLATE_NOT_FOUND'
  | 'SCHEDULE_NOT_FOUND'
  | 'AGENT_NOT_FOUND'
  | 'NAME_TAKEN'
  | 'CODE_TAKEN'
  | 'SITE_INACTIVE'
  | 'TEMPLATE_INACTIVE'
  | 'DATE_OUTSIDE_PERIOD'
  | 'SCHEDULE_PERIOD_OVERLAP'
  | 'SCHEDULE_HAS_VIOLATIONS'
  | 'VERSION_CONFLICT'
  // #1080 time off
  | 'FORBIDDEN'
  | 'TIME_OFF_NOT_FOUND'
  | 'TIME_OFF_TYPE_NOT_FOUND'
  | 'TIME_OFF_TYPE_INACTIVE'
  | 'TIME_OFF_OVERLAP'
  | 'TIME_OFF_TOO_FAR_BACK'
  | 'TIME_OFF_NOT_OPEN'
  | 'SELF_DECISION';

export type WfmErrorKind = 'INVALID' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT';

const ERROR_KIND: Record<WfmErrorCode, WfmErrorKind> = {
  INVALID_INPUT: 'INVALID',
  INVALID_LABOR_RULES: 'INVALID',
  INVALID_SEGMENTS: 'INVALID',
  SITE_NOT_FOUND: 'NOT_FOUND',
  LABOR_RULE_SET_NOT_FOUND: 'NOT_FOUND',
  TEMPLATE_NOT_FOUND: 'NOT_FOUND',
  SCHEDULE_NOT_FOUND: 'NOT_FOUND',
  AGENT_NOT_FOUND: 'NOT_FOUND',
  NAME_TAKEN: 'CONFLICT',
  CODE_TAKEN: 'CONFLICT',
  SITE_INACTIVE: 'CONFLICT',
  TEMPLATE_INACTIVE: 'CONFLICT',
  DATE_OUTSIDE_PERIOD: 'INVALID',
  SCHEDULE_PERIOD_OVERLAP: 'CONFLICT',
  SCHEDULE_HAS_VIOLATIONS: 'CONFLICT',
  VERSION_CONFLICT: 'CONFLICT',
  FORBIDDEN: 'FORBIDDEN',
  TIME_OFF_NOT_FOUND: 'NOT_FOUND',
  TIME_OFF_TYPE_NOT_FOUND: 'INVALID',
  TIME_OFF_TYPE_INACTIVE: 'INVALID',
  TIME_OFF_OVERLAP: 'CONFLICT',
  TIME_OFF_TOO_FAR_BACK: 'INVALID',
  TIME_OFF_NOT_OPEN: 'CONFLICT',
  SELF_DECISION: 'FORBIDDEN',
};

export class WfmError extends Error {
  readonly kind: WfmErrorKind;

  constructor(
    readonly code: WfmErrorCode,
    readonly field?: string,
    /** SCHEDULE_HAS_VIOLATIONS: what blocks the publish */
    readonly violations?: Violation[],
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = 'WfmError';
    this.kind = ERROR_KIND[code];
  }
}

export interface WfmActor {
  tenantId: string;
  userId: string;
}

export interface SiteView {
  id: string;
  name: string;
  timezone: string;
  laborRuleSetId: string | null;
  isActive: boolean;
  version: number;
}

export interface LaborRuleSetView {
  id: string;
  name: string;
  rules: LaborRules;
  version: number;
}

export interface ShiftTemplateView {
  id: string;
  siteId: string;
  code: string;
  name: string;
  startLocal: string;
  durationMin: number;
  segments: ShiftSegment[];
  isActive: boolean;
  version: number;
}

export type ScheduleStatus = 'DRAFT' | 'PUBLISHED';

export interface ScheduleView {
  id: string;
  siteId: string;
  name: string;
  periodStart: string;
  periodEnd: string;
  status: ScheduleStatus;
  version: number;
  publishedVersion: number | null;
  publishedAt: string | null;
  /** true when agents see an older version than the one being edited */
  hasUnpublishedChanges: boolean;
}

export interface AssignmentView {
  userId: string;
  dateLocal: string;
  templateId: string | null;
  templateCode: string;
  startLocal: string;
  durationMin: number;
  segments: ShiftSegment[];
}

/** #1080 approved time off inside the period, so the grid can show it */
export interface ScheduleTimeOff extends TimeOffSpan {
  userId: string;
  typeCode: string;
}

export interface ScheduleDetail extends ScheduleView {
  timezone: string;
  assignments: AssignmentView[];
  timeOff: ScheduleTimeOff[];
  violations: Violation[];
}

export interface AssignableAgent {
  userId: string;
  displayName: string;
  teamId: string | null;
}

/** One cell of the schedule grid: a template puts a shift there, `null` clears it. */
export interface AssignmentChange {
  userId: string;
  dateLocal: string;
  templateId: string | null;
}

export interface MyShift {
  id: string;
  siteId: string;
  siteName: string;
  timezone: string;
  dateLocal: string;
  startUtc: string;
  endUtc: string;
  templateCode: string;
  segments: { activity: string; startUtc: string; endUtc: string }[];
  /** #1080 approved time off of the agent covers this shift: the planner still has to change it */
  onTimeOff: boolean;
}

export const WFM_NAME_MAX = 80;
export const WFM_ASSIGNMENT_BATCH_MAX = 500;
export const WFM_MY_SHIFTS_DAYS = 28;
/** checking and publishing a full schedule (hundreds of agents × 28 days) takes longer than the default 5 s */
const HEAVY = { timeout: 30_000 };

type Tx = Prisma.TransactionClient;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new WfmError('INVALID_INPUT', 'body');
  return value as Record<string, unknown>;
}

export function name(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') throw new WfmError('INVALID_INPUT', field);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > WFM_NAME_MAX) throw new WfmError('INVALID_INPUT', field);
  return trimmed;
}

export function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new WfmError('INVALID_INPUT', field);
  return value.toLowerCase();
}

export function version(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    throw new WfmError('INVALID_INPUT', 'expectedVersion');
  return value;
}

export function localDate(value: unknown, field: string): string {
  if (!isLocalDate(value)) throw new WfmError('INVALID_INPUT', field);
  return value;
}

export const toDate = (local: string) => new Date(`${local}T00:00:00.000Z`);
export const fromDate = (date: Date) => date.toISOString().slice(0, 10);

function rethrowRule(error: unknown): never {
  if (error instanceof WfmRuleError) throw new WfmError(error.code, error.field);
  throw error;
}

export function uniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function siteView(row: {
  id: string;
  name: string;
  timezone: string;
  laborRuleSetId: string | null;
  isActive: boolean;
  version: number;
}): SiteView {
  return {
    id: row.id,
    name: row.name,
    timezone: row.timezone,
    laborRuleSetId: row.laborRuleSetId,
    isActive: row.isActive,
    version: row.version,
  };
}

function templateView(row: {
  id: string;
  siteId: string;
  code: string;
  name: string;
  startLocal: string;
  durationMin: number;
  segments: Prisma.JsonValue;
  isActive: boolean;
  version: number;
}): ShiftTemplateView {
  return {
    id: row.id,
    siteId: row.siteId,
    code: row.code,
    name: row.name,
    startLocal: row.startLocal,
    durationMin: row.durationMin,
    segments: row.segments as unknown as ShiftSegment[],
    isActive: row.isActive,
    version: row.version,
  };
}

function scheduleView(row: {
  id: string;
  siteId: string;
  name: string;
  periodStart: Date;
  periodEnd: Date;
  status: string;
  version: number;
  publishedVersion: number | null;
  publishedAt: Date | null;
}): ScheduleView {
  return {
    id: row.id,
    siteId: row.siteId,
    name: row.name,
    periodStart: fromDate(row.periodStart),
    periodEnd: fromDate(row.periodEnd),
    status: row.status as ScheduleStatus,
    version: row.version,
    publishedVersion: row.publishedVersion,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    hasUnpublishedChanges: row.status === 'PUBLISHED' && row.publishedVersion !== row.version,
  };
}

export class WfmScheduling {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(
    actor: WfmActor,
    work: (tx: Tx) => Promise<T>,
    options?: { timeout?: number },
  ): Promise<T> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, work, options);
  }

  // ───────────────────────────── labor rule sets ─────────────────────────────

  listLaborRuleSets(actor: WfmActor): Promise<LaborRuleSetView[]> {
    return this.run(actor, async (tx) => {
      const rows = await tx.wfmLaborRuleSet.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] });
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        rules: row.rules as LaborRules,
        version: row.version,
      }));
    });
  }

  async createLaborRuleSet(actor: WfmActor, input: unknown): Promise<LaborRuleSetView> {
    const body = record(input);
    const setName = name(body.name);
    const rules = this.laborRules(body.rules);
    try {
      return await this.run(actor, async (tx) => {
        const row = await tx.wfmLaborRuleSet.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            name: setName,
            rules: rules as Prisma.InputJsonObject,
          },
        });
        return { id: row.id, name: row.name, rules, version: row.version };
      });
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
      throw error;
    }
  }

  async updateLaborRuleSet(actor: WfmActor, id: string, input: unknown): Promise<LaborRuleSetView> {
    const body = record(input);
    const setId = uuid(id, 'laborRuleSetId');
    const expected = version(body.expectedVersion);
    const setName = body.name === undefined ? undefined : name(body.name);
    const rules = body.rules === undefined ? undefined : this.laborRules(body.rules);
    try {
      return await this.run(actor, async (tx) => {
        const changed = await tx.wfmLaborRuleSet.updateMany({
          where: { id: setId, version: expected },
          data: {
            ...(setName !== undefined ? { name: setName } : {}),
            ...(rules !== undefined ? { rules: rules as Prisma.InputJsonObject } : {}),
            version: { increment: 1 },
            updatedAt: this.now(),
          },
        });
        const row = await tx.wfmLaborRuleSet.findUnique({ where: { id: setId } });
        if (!row) throw new WfmError('LABOR_RULE_SET_NOT_FOUND');
        if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
        return { id: row.id, name: row.name, rules: row.rules as LaborRules, version: row.version };
      });
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
      throw error;
    }
  }

  private laborRules(value: unknown): LaborRules {
    try {
      return parseLaborRules(value);
    } catch (error) {
      return rethrowRule(error);
    }
  }

  // ───────────────────────────── sites ─────────────────────────────

  listSites(actor: WfmActor): Promise<SiteView[]> {
    return this.run(actor, async (tx) =>
      (await tx.site.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] })).map(siteView),
    );
  }

  async createSite(actor: WfmActor, input: unknown): Promise<SiteView> {
    const body = record(input);
    const siteName = name(body.name);
    if (!isIanaTimezone(body.timezone)) throw new WfmError('INVALID_INPUT', 'timezone');
    const timezone = body.timezone;
    const laborRuleSetId =
      body.laborRuleSetId == null ? null : uuid(body.laborRuleSetId, 'laborRuleSetId');
    try {
      return await this.run(actor, async (tx) => {
        if (laborRuleSetId) await this.requireLaborRuleSet(tx, laborRuleSetId);
        const row = await tx.site.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            name: siteName,
            timezone,
            laborRuleSetId,
          },
        });
        return siteView(row);
      });
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
      throw error;
    }
  }

  /**
   * The timezone of a site cannot change once the site has a schedule: published shifts were materialized with
   * the old zone and would silently disagree with the drafts.
   */
  async updateSite(actor: WfmActor, id: string, input: unknown): Promise<SiteView> {
    const body = record(input);
    const siteId = uuid(id, 'siteId');
    const expected = version(body.expectedVersion);
    const siteName = body.name === undefined ? undefined : name(body.name);
    if (body.timezone !== undefined && !isIanaTimezone(body.timezone))
      throw new WfmError('INVALID_INPUT', 'timezone');
    const timezone = body.timezone as string | undefined;
    const laborRuleSetId =
      body.laborRuleSetId === undefined
        ? undefined
        : body.laborRuleSetId === null
          ? null
          : uuid(body.laborRuleSetId, 'laborRuleSetId');
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean')
      throw new WfmError('INVALID_INPUT', 'isActive');
    const isActive = body.isActive as boolean | undefined;
    try {
      return await this.run(actor, async (tx) => {
        // the same row lock as createSchedule, so a schedule cannot appear between the check and the change
        await tx.$queryRaw`SELECT id FROM sites WHERE id = ${siteId}::uuid FOR UPDATE`;
        const current = await tx.site.findUnique({ where: { id: siteId } });
        if (!current) throw new WfmError('SITE_NOT_FOUND');
        if (laborRuleSetId) await this.requireLaborRuleSet(tx, laborRuleSetId);
        if (timezone !== undefined && timezone !== current.timezone) {
          const used = await tx.wfmSchedule.findFirst({ where: { siteId }, select: { id: true } });
          if (used) throw new WfmError('INVALID_INPUT', 'timezone');
        }
        const changed = await tx.site.updateMany({
          where: { id: siteId, version: expected },
          data: {
            ...(siteName !== undefined ? { name: siteName } : {}),
            ...(timezone !== undefined ? { timezone } : {}),
            ...(laborRuleSetId !== undefined ? { laborRuleSetId } : {}),
            ...(isActive !== undefined ? { isActive } : {}),
            version: { increment: 1 },
            updatedAt: this.now(),
          },
        });
        if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
        return siteView(await tx.site.findUniqueOrThrow({ where: { id: siteId } }));
      });
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
      throw error;
    }
  }

  private async requireLaborRuleSet(tx: Tx, id: string): Promise<void> {
    const found = await tx.wfmLaborRuleSet.findUnique({ where: { id }, select: { id: true } });
    if (!found) throw new WfmError('LABOR_RULE_SET_NOT_FOUND', 'laborRuleSetId');
  }

  // ───────────────────────────── activity types ─────────────────────────────

  listActivityTypes(actor: WfmActor): Promise<ActivityType[]> {
    return this.run(actor, (tx) => this.activityTypes(tx));
  }

  private async activityTypes(tx: Tx): Promise<ActivityType[]> {
    const custom = await tx.wfmActivityType.findMany({ orderBy: { code: 'asc' } });
    return [
      ...BUILT_IN_ACTIVITY_TYPES,
      ...custom.map((row) => ({
        code: row.code,
        name: row.name,
        isPaid: row.isPaid,
        isProductive: row.isProductive,
        builtIn: false,
      })),
    ];
  }

  async createActivityType(actor: WfmActor, input: unknown): Promise<ActivityType> {
    const body = record(input);
    if (typeof body.code !== 'string' || !ACTIVITY_CODE.test(body.code))
      throw new WfmError('INVALID_INPUT', 'code');
    const code = body.code;
    if (BUILT_IN_ACTIVITY_TYPES.some((type) => type.code === code))
      throw new WfmError('CODE_TAKEN', 'code');
    const typeName = name(body.name);
    if (typeof body.isPaid !== 'boolean') throw new WfmError('INVALID_INPUT', 'isPaid');
    if (typeof body.isProductive !== 'boolean') throw new WfmError('INVALID_INPUT', 'isProductive');
    const { isPaid, isProductive } = body;
    try {
      await this.run(actor, (tx) =>
        tx.wfmActivityType.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            code,
            name: typeName,
            isPaid,
            isProductive,
          },
        }),
      );
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('CODE_TAKEN', 'code');
      throw error;
    }
    return { code, name: typeName, isPaid, isProductive, builtIn: false };
  }

  // ───────────────────────────── shift templates ─────────────────────────────

  listShiftTemplates(actor: WfmActor, siteId: string): Promise<ShiftTemplateView[]> {
    const site = uuid(siteId, 'siteId');
    return this.run(actor, async (tx) =>
      (
        await tx.wfmShiftTemplate.findMany({
          where: { siteId: site },
          orderBy: [{ startLocal: 'asc' }, { code: 'asc' }],
        })
      ).map(templateView),
    );
  }

  async createShiftTemplate(actor: WfmActor, input: unknown): Promise<ShiftTemplateView> {
    const body = record(input);
    const siteId = uuid(body.siteId, 'siteId');
    if (typeof body.code !== 'string' || !TEMPLATE_CODE.test(body.code))
      throw new WfmError('INVALID_INPUT', 'code');
    const code = body.code;
    const templateName = name(body.name);
    const shape = this.shiftShape(body.startLocal, body.durationMin);
    try {
      return await this.run(actor, async (tx) => {
        const site = await tx.site.findUnique({ where: { id: siteId } });
        if (!site) throw new WfmError('SITE_NOT_FOUND', 'siteId');
        if (!site.isActive) throw new WfmError('SITE_INACTIVE', 'siteId');
        const segments = await this.segments(tx, body.segments ?? [], shape.durationMin);
        const row = await tx.wfmShiftTemplate.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            siteId,
            code,
            name: templateName,
            ...shape,
            segments: segments as unknown as Prisma.InputJsonArray,
          },
        });
        return templateView(row);
      });
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('CODE_TAKEN', 'code');
      throw error;
    }
  }

  /** Editing a template changes shifts planned afterwards; shifts already in a schedule keep their copy. */
  async updateShiftTemplate(
    actor: WfmActor,
    id: string,
    input: unknown,
  ): Promise<ShiftTemplateView> {
    const body = record(input);
    const templateId = uuid(id, 'templateId');
    const expected = version(body.expectedVersion);
    const templateName = body.name === undefined ? undefined : name(body.name);
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean')
      throw new WfmError('INVALID_INPUT', 'isActive');
    const isActive = body.isActive as boolean | undefined;
    return this.run(actor, async (tx) => {
      const current = await tx.wfmShiftTemplate.findUnique({ where: { id: templateId } });
      if (!current) throw new WfmError('TEMPLATE_NOT_FOUND');
      const shape = this.shiftShape(
        body.startLocal ?? current.startLocal,
        body.durationMin ?? current.durationMin,
      );
      const segments = await this.segments(
        tx,
        body.segments ?? current.segments,
        shape.durationMin,
      );
      const changed = await tx.wfmShiftTemplate.updateMany({
        where: { id: templateId, version: expected },
        data: {
          ...(templateName !== undefined ? { name: templateName } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
          ...shape,
          segments: segments as unknown as Prisma.InputJsonArray,
          version: { increment: 1 },
          updatedAt: this.now(),
        },
      });
      if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
      return templateView(
        await tx.wfmShiftTemplate.findUniqueOrThrow({ where: { id: templateId } }),
      );
    });
  }

  private shiftShape(startLocal: unknown, durationMin: unknown) {
    if (!isLocalTime(startLocal)) throw new WfmError('INVALID_INPUT', 'startLocal');
    if (
      typeof durationMin !== 'number' ||
      !Number.isInteger(durationMin) ||
      durationMin < SHIFT_MIN_MINUTES ||
      durationMin > SHIFT_MAX_MINUTES
    )
      throw new WfmError('INVALID_INPUT', 'durationMin');
    return { startLocal, durationMin };
  }

  private async segments(tx: Tx, value: unknown, durationMin: number): Promise<ShiftSegment[]> {
    const known = new Set((await this.activityTypes(tx)).map((type) => type.code));
    try {
      return parseSegments(value, durationMin, known);
    } catch (error) {
      return rethrowRule(error);
    }
  }

  // ───────────────────────────── schedules ─────────────────────────────

  /** Active agents and supervisors of the tenant: the rows of the schedule grid. */
  listAssignableAgents(actor: WfmActor): Promise<AssignableAgent[]> {
    return this.run(actor, async (tx) =>
      (
        await tx.user.findMany({
          where: { isActive: true, role: { in: ['AGENT', 'SUPERVISOR'] } },
          select: { id: true, displayName: true, teamId: true },
          orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
        })
      ).map((row) => ({ userId: row.id, displayName: row.displayName, teamId: row.teamId })),
    );
  }

  listSchedules(actor: WfmActor, siteId?: string): Promise<ScheduleView[]> {
    const site = siteId === undefined ? undefined : uuid(siteId, 'siteId');
    return this.run(actor, async (tx) =>
      (
        await tx.wfmSchedule.findMany({
          where: site ? { siteId: site } : {},
          orderBy: [{ periodStart: 'desc' }, { id: 'asc' }],
          take: 200,
        })
      ).map(scheduleView),
    );
  }

  /** One schedule per site per calendar day: two schedules of a site never share a date. */
  async createSchedule(actor: WfmActor, input: unknown): Promise<ScheduleView> {
    const body = record(input);
    const siteId = uuid(body.siteId, 'siteId');
    const scheduleName = name(body.name);
    const periodStart = localDate(body.periodStart, 'periodStart');
    const periodEnd = localDate(body.periodEnd, 'periodEnd');
    const days = dayNumber(periodEnd) - dayNumber(periodStart) + 1;
    if (days < 1 || days > SCHEDULE_MAX_DAYS) throw new WfmError('INVALID_INPUT', 'periodEnd');
    return this.run(actor, async (tx) => {
      // serializes schedule creation of one site so two overlapping periods cannot both pass the check
      const sites = await tx.$queryRaw<{ is_active: boolean }[]>`
        SELECT is_active FROM sites WHERE id = ${siteId}::uuid FOR UPDATE`;
      if (!sites[0]) throw new WfmError('SITE_NOT_FOUND', 'siteId');
      if (!sites[0].is_active) throw new WfmError('SITE_INACTIVE', 'siteId');
      const overlapping = await tx.wfmSchedule.findFirst({
        where: {
          siteId,
          periodStart: { lte: toDate(periodEnd) },
          periodEnd: { gte: toDate(periodStart) },
        },
        select: { id: true },
      });
      if (overlapping) throw new WfmError('SCHEDULE_PERIOD_OVERLAP', 'periodStart');
      const row = await tx.wfmSchedule.create({
        data: {
          id: randomUUID(),
          tenantId: actor.tenantId,
          siteId,
          name: scheduleName,
          periodStart: toDate(periodStart),
          periodEnd: toDate(periodEnd),
          createdByUserId: actor.userId,
        },
      });
      return scheduleView(row);
    });
  }

  getSchedule(actor: WfmActor, id: string): Promise<ScheduleDetail> {
    const scheduleId = uuid(id, 'scheduleId');
    return this.run(actor, (tx) => this.detail(tx, scheduleId));
  }

  /**
   * Paints cells of the grid. Rules are not enforced here, so a planner can lay out a week and then fix what
   * the returned violations point at; publishing is where a broken rule stops.
   */
  async setAssignments(actor: WfmActor, id: string, input: unknown): Promise<ScheduleDetail> {
    const scheduleId = uuid(id, 'scheduleId');
    const body = record(input);
    if (
      !Array.isArray(body.changes) ||
      body.changes.length < 1 ||
      body.changes.length > WFM_ASSIGNMENT_BATCH_MAX
    )
      throw new WfmError('INVALID_INPUT', 'changes');
    const seen = new Set<string>();
    const changes: AssignmentChange[] = body.changes.map((raw, index) => {
      const change = record(raw);
      const parsed = {
        userId: uuid(change.userId, `changes.${index}.userId`),
        dateLocal: localDate(change.dateLocal, `changes.${index}.dateLocal`),
        templateId:
          change.templateId === null
            ? null
            : uuid(change.templateId, `changes.${index}.templateId`),
      };
      const key = `${parsed.userId}:${parsed.dateLocal}`;
      if (seen.has(key)) throw new WfmError('INVALID_INPUT', `changes.${index}`);
      seen.add(key);
      return parsed;
    });
    return this.run(
      actor,
      async (tx) => {
        const schedule = await this.lockSchedule(tx, scheduleId);
        const start = fromDate(schedule.periodStart);
        const end = fromDate(schedule.periodEnd);
        for (const [index, change] of changes.entries()) {
          if (change.dateLocal < start || change.dateLocal > end)
            throw new WfmError('DATE_OUTSIDE_PERIOD', `changes.${index}.dateLocal`);
        }
        const templateIds = [...new Set(changes.flatMap((change) => change.templateId ?? []))];
        const templates = new Map(
          (
            await tx.wfmShiftTemplate.findMany({
              where: { id: { in: templateIds }, siteId: schedule.siteId },
            })
          ).map((row) => [row.id, row]),
        );
        const userIds = [
          ...new Set(changes.filter((change) => change.templateId).map((change) => change.userId)),
        ];
        const agents = new Set(
          (
            await tx.user.findMany({
              where: { id: { in: userIds }, isActive: true, role: { in: ['AGENT', 'SUPERVISOR'] } },
              select: { id: true },
            })
          ).map((row) => row.id),
        );
        for (const [index, change] of changes.entries()) {
          const where = { scheduleId, userId: change.userId, dateLocal: toDate(change.dateLocal) };
          if (!change.templateId) {
            await tx.wfmShiftAssignment.deleteMany({ where });
            continue;
          }
          const template = templates.get(change.templateId);
          if (!template) throw new WfmError('TEMPLATE_NOT_FOUND', `changes.${index}.templateId`);
          if (!template.isActive)
            throw new WfmError('TEMPLATE_INACTIVE', `changes.${index}.templateId`);
          if (!agents.has(change.userId))
            throw new WfmError('AGENT_NOT_FOUND', `changes.${index}.userId`);
          const shape = {
            templateId: template.id,
            templateCode: template.code,
            startLocal: template.startLocal,
            durationMin: template.durationMin,
            segments: template.segments as Prisma.InputJsonValue,
          };
          await tx.wfmShiftAssignment.upsert({
            where: {
              tenantId_scheduleId_userId_dateLocal: { tenantId: actor.tenantId, ...where },
            },
            create: { id: randomUUID(), tenantId: actor.tenantId, ...where, ...shape },
            update: shape,
          });
        }
        await tx.wfmSchedule.update({
          where: { id: scheduleId },
          data: { version: { increment: 1 }, updatedAt: this.now() },
        });
        return this.detail(tx, scheduleId);
      },
      HEAVY,
    );
  }

  /**
   * Publishes the version the planner is looking at. Refused while any hard rule is broken; otherwise the
   * shifts agents see for this schedule are replaced as one transaction.
   */
  async publish(actor: WfmActor, id: string, input: unknown): Promise<ScheduleDetail> {
    const scheduleId = uuid(id, 'scheduleId');
    const expected = version(record(input).expectedVersion);
    return this.run(
      actor,
      async (tx) => {
        // one publish per tenant at a time: two schedules that share an agent must see each other's shifts
        await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended('wfm-publish:' || ${actor.tenantId}, 0))`;
        const schedule = await this.lockSchedule(tx, scheduleId);
        if (schedule.version !== expected) throw new WfmError('VERSION_CONFLICT');
        const detail = await this.detail(tx, scheduleId);
        if (detail.violations.length)
          throw new WfmError('SCHEDULE_HAS_VIOLATIONS', undefined, detail.violations);

        await tx.wfmShiftInstance.deleteMany({ where: { scheduleId } });
        const instances: Prisma.WfmShiftInstanceCreateManyInput[] = [];
        const segments: Prisma.WfmShiftSegmentCreateManyInput[] = [];
        for (const assignment of detail.assignments) {
          const startMin = minutesOfLocalTime(assignment.startLocal);
          const at = (offsetMin: number) =>
            wallClockToUtc(detail.timezone, assignment.dateLocal, startMin + offsetMin);
          const instanceId = randomUUID();
          instances.push({
            id: instanceId,
            tenantId: actor.tenantId,
            scheduleId,
            siteId: detail.siteId,
            userId: assignment.userId,
            dateLocal: toDate(assignment.dateLocal),
            startUtc: at(0),
            endUtc: at(assignment.durationMin),
            templateId: assignment.templateId,
            templateCode: assignment.templateCode,
          });
          for (const segment of assignment.segments) {
            const startUtc = at(segment.offsetMin);
            const endUtc = at(segment.offsetMin + segment.durationMin);
            // a segment that falls wholly inside a clock gap has no duration on that night
            if (endUtc > startUtc)
              segments.push({
                id: randomUUID(),
                tenantId: actor.tenantId,
                instanceId,
                activityCode: segment.activity,
                startUtc,
                endUtc,
              });
          }
        }
        if (instances.length) await tx.wfmShiftInstance.createMany({ data: instances });
        if (segments.length) await tx.wfmShiftSegment.createMany({ data: segments });
        await tx.wfmSchedule.update({
          where: { id: scheduleId },
          data: {
            status: 'PUBLISHED',
            publishedVersion: schedule.version,
            publishedAt: this.now(),
            publishedByUserId: actor.userId,
            updatedAt: this.now(),
          },
        });
        return this.detail(tx, scheduleId);
      },
      HEAVY,
    );
  }

  private async lockSchedule(tx: Tx, scheduleId: string) {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM wfm_schedules WHERE id = ${scheduleId}::uuid FOR UPDATE`;
    if (!locked[0]) throw new WfmError('SCHEDULE_NOT_FOUND');
    return tx.wfmSchedule.findUniqueOrThrow({ where: { id: scheduleId } });
  }

  private async detail(tx: Tx, scheduleId: string): Promise<ScheduleDetail> {
    const schedule = await tx.wfmSchedule.findUnique({ where: { id: scheduleId } });
    if (!schedule) throw new WfmError('SCHEDULE_NOT_FOUND');
    const site = await tx.site.findUniqueOrThrow({ where: { id: schedule.siteId } });
    const ruleSet = site.laborRuleSetId
      ? await tx.wfmLaborRuleSet.findUnique({ where: { id: site.laborRuleSetId } })
      : null;
    const rules = ruleSet ? parseLaborRules(ruleSet.rules) : {};
    const rows = await tx.wfmShiftAssignment.findMany({
      where: { scheduleId },
      orderBy: [{ dateLocal: 'asc' }, { userId: 'asc' }],
    });
    const assignments: AssignmentView[] = rows.map((row) => ({
      userId: row.userId,
      dateLocal: fromDate(row.dateLocal),
      templateId: row.templateId,
      templateCode: row.templateCode,
      startLocal: row.startLocal,
      durationMin: row.durationMin,
      segments: row.segments as unknown as ShiftSegment[],
    }));

    const types = await this.activityTypes(tx);
    const paid = new Set(types.filter((type) => type.isPaid).map((type) => type.code));
    const shifts: PlannedShift[] = assignments.map((assignment) =>
      planShift({ ...assignment, timeZone: site.timezone, paidActivities: paid }),
    );
    const userIds = [...new Set(assignments.map((assignment) => assignment.userId))];
    if (userIds.length)
      shifts.push(...(await this.publishedElsewhere(tx, schedule, userIds, paid)));
    // #1080 approved time off of anyone in the period (a day either side for night shifts)
    const leave = await tx.wfmTimeOffRequest.findMany({
      where: {
        status: 'APPROVED',
        startDate: { lte: toDate(addDays(fromDate(schedule.periodEnd), 1)) },
        endDate: { gte: toDate(addDays(fromDate(schedule.periodStart), -1)) },
      },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });
    const timeOff: ScheduleTimeOff[] = leave.map((row) => ({
      userId: row.userId,
      typeCode: row.typeCode,
      startDate: fromDate(row.startDate),
      endDate: fromDate(row.endDate),
      startLocal: row.startLocal,
      endLocal: row.endLocal,
    }));
    const offInstants = timeOff.map((item) => ({
      userId: item.userId,
      ...spanInstants(item, site.timezone),
    }));
    return {
      ...scheduleView(schedule),
      timezone: site.timezone,
      assignments,
      timeOff,
      violations: [
        ...findViolations(shifts, rules),
        ...timeOffViolations(shifts, offInstants),
      ].sort(
        (left, right) =>
          left.dateLocal.localeCompare(right.dateLocal) ||
          left.userId.localeCompare(right.userId) ||
          left.code.localeCompare(right.code),
      ),
    };
  }

  /** Shifts the same agents already have published by other schedules, as context for the checks. */
  private async publishedElsewhere(
    tx: Tx,
    schedule: { id: string; periodStart: Date; periodEnd: Date },
    userIds: string[],
    paid: ReadonlySet<string>,
  ): Promise<PlannedShift[]> {
    const range = contextRange(fromDate(schedule.periodStart), fromDate(schedule.periodEnd));
    const instances = await tx.wfmShiftInstance.findMany({
      where: {
        scheduleId: { not: schedule.id },
        userId: { in: userIds },
        dateLocal: { gte: toDate(range.from), lte: toDate(range.to) },
      },
    });
    if (!instances.length) return [];
    const segments = await tx.wfmShiftSegment.findMany({
      where: { instanceId: { in: instances.map((instance) => instance.id) } },
    });
    const unpaidMs = new Map<string, number>();
    for (const segment of segments) {
      if (paid.has(segment.activityCode)) continue;
      unpaidMs.set(
        segment.instanceId,
        (unpaidMs.get(segment.instanceId) ?? 0) +
          (segment.endUtc.getTime() - segment.startUtc.getTime()),
      );
    }
    return instances.map((instance) => {
      const lengthMs = instance.endUtc.getTime() - instance.startUtc.getTime();
      return {
        userId: instance.userId,
        dateLocal: fromDate(instance.dateLocal),
        startMs: instance.startUtc.getTime(),
        endMs: instance.endUtc.getTime(),
        paidMin: Math.round((lengthMs - (unpaidMs.get(instance.id) ?? 0)) / 60_000),
        // the break rule is the business of the schedule that owns the shift
        longestStretchMin: 0,
        restMin: 0,
        external: true,
      };
    });
  }

  // ───────────────────────────── agent self-service ─────────────────────────────

  /** The caller's own published shifts from now to four weeks ahead; a draft is never visible here. */
  myShifts(actor: WfmActor): Promise<MyShift[]> {
    const from = this.now();
    const to = new Date(from.getTime() + WFM_MY_SHIFTS_DAYS * 24 * 60 * 60_000);
    return this.run(actor, async (tx) => {
      const instances = await tx.wfmShiftInstance.findMany({
        where: { userId: actor.userId, endUtc: { gt: from }, startUtc: { lt: to } },
        orderBy: [{ startUtc: 'asc' }, { id: 'asc' }],
      });
      if (!instances.length) return [];
      const sites = new Map(
        (
          await tx.site.findMany({
            where: { id: { in: [...new Set(instances.map((instance) => instance.siteId))] } },
          })
        ).map((site) => [site.id, site]),
      );
      const segments = await tx.wfmShiftSegment.findMany({
        where: { instanceId: { in: instances.map((instance) => instance.id) } },
        orderBy: [{ startUtc: 'asc' }, { id: 'asc' }],
      });
      const leave = await tx.wfmTimeOffRequest.findMany({
        where: {
          userId: actor.userId,
          status: 'APPROVED',
          endDate: { gte: toDate(addDays(fromDate(from), -1)) },
          startDate: { lte: toDate(addDays(fromDate(to), 1)) },
        },
      });
      return instances.map((instance) => {
        const site = sites.get(instance.siteId)!;
        const onTimeOff = leave.some((row) => {
          const span = spanInstants(
            {
              startDate: fromDate(row.startDate),
              endDate: fromDate(row.endDate),
              startLocal: row.startLocal,
              endLocal: row.endLocal,
            },
            site.timezone,
          );
          return (
            span.startMs < instance.endUtc.getTime() && instance.startUtc.getTime() < span.endMs
          );
        });
        return {
          onTimeOff,
          id: instance.id,
          siteId: site.id,
          siteName: site.name,
          timezone: site.timezone,
          dateLocal: fromDate(instance.dateLocal),
          startUtc: instance.startUtc.toISOString(),
          endUtc: instance.endUtc.toISOString(),
          templateCode: instance.templateCode,
          segments: segments
            .filter((segment) => segment.instanceId === instance.id)
            .map((segment) => ({
              activity: segment.activityCode,
              startUtc: segment.startUtc.toISOString(),
              endUtc: segment.endUtc.toISOString(),
            })),
        };
      });
    });
  }
}
