/** #1073: client of `/api/v1/wfm` for sites, labor rules, activity types, shift templates and schedules */

export interface LaborRules {
  maxHoursPerDay?: number;
  maxHoursPerWeek?: number;
  minRestBetweenShiftsHours?: number;
  maxConsecutiveWorkDays?: number;
  minDaysOffPerWeek?: number;
  breakAfterHours?: number;
  minBreakMinutes?: number;
  nightShiftStartLocal?: string;
  overtimePolicy?: { allowed: boolean; maxHoursPerWeek?: number };
}

export interface LaborRuleSet {
  id: string;
  name: string;
  rules: LaborRules;
  version: number;
}

export interface Site {
  id: string;
  name: string;
  timezone: string;
  laborRuleSetId: string | null;
  isActive: boolean;
  version: number;
}

/** #1202 how staffing counts an activity and how the board colours it */
export const ACTIVITY_CATEGORIES = [
  'PRODUCTIVE',
  'NON_PRODUCTIVE',
  'BREAK',
  'MEAL',
  'OUT_OF_OFFICE',
  'EXCEPTION',
] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export interface ActivityType {
  code: string;
  name: string;
  isPaid: boolean;
  isProductive: boolean;
  builtIn: boolean;
  category: ActivityCategory;
  color: string | null;
  countsAdherence: boolean;
  agentEditable: boolean;
  payrollCode: string | null;
  /** a built-in type has none */
  version: number | null;
}

export interface ActivityTypeInput {
  code: string;
  name: string;
  isPaid: boolean;
  category: ActivityCategory;
  color?: string;
  countsAdherence: boolean;
  agentEditable: boolean;
  payrollCode?: string;
}

export interface ActivityTypePatch {
  expectedVersion: number;
  name?: string;
  isPaid?: boolean;
  category?: ActivityCategory;
  color?: string;
  countsAdherence?: boolean;
  agentEditable?: boolean;
  payrollCode?: string;
}

export interface ShiftSegment {
  activity: string;
  offsetMin: number;
  durationMin: number;
}

export interface ShiftTemplate {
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

export interface Schedule {
  id: string;
  siteId: string;
  name: string;
  periodStart: string;
  periodEnd: string;
  status: ScheduleStatus;
  version: number;
  publishedVersion: number | null;
  publishedAt: string | null;
  hasUnpublishedChanges: boolean;
}

export interface Assignment {
  userId: string;
  dateLocal: string;
  templateId: string | null;
  templateCode: string;
  startLocal: string;
  durationMin: number;
  segments: ShiftSegment[];
}

export type ViolationCode =
  | 'SHIFT_OVERLAP'
  | 'MIN_REST_BETWEEN_SHIFTS'
  | 'MAX_HOURS_PER_DAY'
  | 'MAX_HOURS_PER_WEEK'
  | 'MAX_CONSECUTIVE_WORK_DAYS'
  | 'MIN_DAYS_OFF_PER_WEEK'
  | 'BREAK_REQUIRED'
  | 'SHIFT_IN_CLOCK_GAP'
  | 'ON_TIME_OFF';

export interface Violation {
  code: ViolationCode;
  userId: string;
  dateLocal: string;
  limit?: number;
  actual?: number;
}

/** #1080 approved time off inside the period, wall clock of the agent */
export interface ScheduleTimeOff {
  userId: string;
  typeCode: string;
  startDate: string;
  endDate: string;
  startLocal: string | null;
  endLocal: string | null;
}

export interface ScheduleDetail extends Schedule {
  timezone: string;
  assignments: Assignment[];
  timeOff: ScheduleTimeOff[];
  violations: Violation[];
}

export interface AssignableAgent {
  userId: string;
  displayName: string;
  teamId: string | null;
}

export interface AssignmentChange {
  userId: string;
  dateLocal: string;
  templateId: string | null;
}

export interface TimeOffType {
  code: string;
  name: string;
  isPaid: boolean;
  isActive: boolean;
  builtIn: boolean;
}

export type TimeOffStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface TimeOffDecisionItem {
  id: string;
  userId: string;
  userName: string;
  teamId: string | null;
  typeCode: string;
  startDate: string;
  endDate: string;
  startLocal: string | null;
  endLocal: string | null;
  note: string | null;
  status: TimeOffStatus;
  version: number;
  createdAt: string;
  decidedAt: string | null;
  decidedByName: string | null;
  decisionNote: string | null;
  impact: {
    publishedShifts: { dateLocal: string; siteName: string; templateCode: string }[];
    teamAlsoOff: number;
  };
}

/** #1080 one agent's adherence on one site-local date, computed by the WFM service */
export interface AdherenceDay {
  userId: string;
  userName: string;
  siteId: string;
  siteName: string;
  dateLocal: string;
  scheduledSec: number;
  adherentSec: number;
  workedSec: number;
  adherencePct: number | null;
  conformancePct: number | null;
  exceptions: {
    startUtc: string;
    endUtc: string;
    expectedActivity: string;
    actualState: string | null;
    id: string;
    status: ExceptionStatus;
    reason: string | null;
  }[];
}

export interface AdherenceSettings {
  graceSec: number;
  exceptionMinSec: number;
  alertSec: number;
  goodPct: number;
  fairPct: number;
  dailyTargetPct: number;
  version: number | null;
  reasonMap: { reasonCode: string; activityCode: string }[];
}

export type AgentState = 'OFFLINE' | 'AVAILABLE' | 'RESERVED' | 'BUSY' | 'ACW' | 'BREAK';
export type ExceptionStatus = 'OPEN' | 'EXCUSED' | 'CONFIRMED';

/** #1202 planning groups (plan §5) */
export type GroupMemberRole = 'PRIMARY' | 'SECONDARY';

export interface PlanningGroupHours {
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
  openLocal: string;
  /** may be 24:00 */
  closeLocal: string;
}

export interface PlanningGroup {
  id: string;
  siteId: string;
  siteName: string;
  timezone: string;
  name: string;
  color: string;
  defaultShrinkagePct: number;
  chatConcurrency: number;
  isActive: boolean;
  version: number;
  queueIds: string[];
  memberCount: number;
  hours: PlanningGroupHours[];
}

export interface GroupMember {
  id: string;
  groupId: string;
  userId: string;
  userName: string;
  teamId: string | null;
  role: GroupMemberRole;
  startDate: string;
  endDate: string | null;
}

export interface PlanningGroupInput {
  name: string;
  color: string;
  defaultShrinkagePct: number;
  chatConcurrency: number;
}

/** the tenant's name for a Not Ready reason */
export interface ReasonLabel {
  th: string;
  en: string;
}

/** #1202 the live board (plan §6.4) */
export interface BoardRow {
  userId: string;
  userName: string;
  teamId: string | null;
  state: AgentState | null;
  stateSince: string | null;
  reasonCode: string | null;
  reasonLabel: ReasonLabel | null;
  scheduledActivity: string | null;
  shift: { startUtc: string; endUtc: string; siteId: string; dateLocal: string } | null;
  inAdherence: boolean;
  outSince: string | null;
  outSec: number;
  scheduledSecToday: number;
  adherentSecToday: number;
  adherencePctToday: number | null;
  computedAt: string;
}

export interface BoardSettings {
  alertSec: number;
  goodPct: number;
  fairPct: number;
  graceSec: number;
}

export interface BoardView {
  rows: BoardRow[];
  summary: {
    total: number;
    inAdherence: number;
    outOfAdherence: number;
    offSchedule: number;
    byActivity: Record<string, number>;
    byState: Record<string, number>;
    openAlerts: number;
  };
  settings: BoardSettings;
  computedAt: string | null;
  serverTime: string;
}

export interface ExceptionView {
  id: string;
  userId: string;
  userName: string;
  siteId: string;
  dateLocal: string;
  startUtc: string;
  endUtc: string;
  expectedActivity: string;
  actualState: string | null;
  status: ExceptionStatus;
  source: 'COMPUTED' | 'MANUAL';
  reason: string | null;
  decidedByUserId: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
}

export interface TimelineView {
  userId: string;
  userName: string;
  dateLocal: string;
  timezone: string | null;
  shifts: {
    instanceId: string;
    startUtc: string;
    endUtc: string;
    templateCode: string;
    segments: { activity: string; startUtc: string; endUtc: string }[];
  }[];
  states: {
    state: AgentState;
    reasonCode: string | null;
    reasonLabel: ReasonLabel | null;
    startUtc: string;
    endUtc: string | null;
  }[];
  exceptions: ExceptionView[];
}

export interface AlertView {
  id: string;
  userId: string;
  userName: string;
  outSince: string;
  alertedAt: string;
  expectedActivity: string;
  actualState: string | null;
  acknowledgedByUserId: string | null;
  acknowledgedByName: string | null;
  acknowledgedAt: string | null;
}

/** a queue or team of the tenant catalog, for the group editor and the board filter */
export interface CatalogEntry {
  id: string;
  name: string;
}

// ───────────────────────── #1222 W4 forecasting ─────────────────────────

export const FORECAST_CHANNELS = [
  'VOICE',
  'WEBCHAT',
  'LINE',
  'FACEBOOK',
  'WHATSAPP',
  'EMAIL',
] as const;
export type ForecastChannel = (typeof FORECAST_CHANNELS)[number];
export type ForecastStatus = 'DRAFT' | 'RUNNING' | 'READY' | 'IN_USE' | 'ARCHIVED' | 'FAILED';
export type ForecastIntervalSource = 'MODEL' | 'MANUAL' | 'IMPORT';

export interface StaffingTargets {
  slTargetPct: number;
  slThresholdSec: number;
  maxOccupancyPct: number;
  shrinkagePct: number;
  chatConcurrency: number;
  chatSlowdownPct: number;
  deferrableSlaHours: number;
}

export interface ForecastProfile extends Omit<StaffingTargets, 'chatConcurrency'> {
  id: string;
  name: string;
  /** null = the planning group's chat concurrency */
  chatConcurrency: number | null;
  version: number;
}

export type ForecastProfileInput = Partial<Omit<ForecastProfile, 'id' | 'version'>> & {
  name: string;
};

export interface SpecialDay {
  id: string;
  /** null = every planning group */
  groupId: string | null;
  dateLocal: string;
  name: string;
  volumeFactor: number;
  ahtFactor: number;
  excludeFromHistory: boolean;
  version: number;
}

export interface SpecialDayInput {
  groupId: string | null;
  dateLocal: string;
  name: string;
  volumeFactor?: number;
  ahtFactor?: number;
  excludeFromHistory?: boolean;
}

export interface HistoryImport {
  id: string;
  groupId: string;
  createdAt: string;
  status: 'COMPLETED' | 'REJECTED';
  rowCount: number;
  acceptedCount: number;
  skippedCount: number;
  errorCount: number;
  errors: { line: number; field: string; code: string }[];
  firstInterval: string | null;
  lastInterval: string | null;
}

export interface Forecast extends StaffingTargets {
  id: string;
  groupId: string;
  name: string;
  startDate: string;
  endDate: string;
  weeks: number;
  channels: ForecastChannel[];
  historyWeeks: number;
  /** days that had work, of the channel with the least */
  historyDays: number;
  /** same-weekday samples behind the model, in weeks (a centre closed at weekends still counts full weeks) */
  historyWeeksUsed: number;
  status: ForecastStatus;
  profileId: string | null;
  lastRunAt: string | null;
  version: number;
}

export interface ForecastInterval {
  channel: ForecastChannel;
  intervalStart: string;
  dateLocal: string;
  /** wall clock of the group's site, minutes from midnight */
  minuteLocal: number;
  volume: number;
  ahtSec: number;
  source: ForecastIntervalSource;
  modelVolume: number | null;
  modelAhtSec: number | null;
}

export interface StaffingRequirement {
  channel: ForecastChannel;
  intervalStart: string;
  workloadErlangs: number;
  onFloor: number;
  scheduled: number;
  expectedSlPct: number | null;
  expectedAsaSec: number | null;
  occupancyPct: number | null;
}

export interface ForecastDetail {
  forecast: Forecast;
  timezone: string;
  intervals: ForecastInterval[];
  requirements: StaffingRequirement[];
  accuracy: {
    byDay: {
      dateLocal: string;
      channel: ForecastChannel;
      actual: number;
      forecast: number;
      wapePct: number | null;
    }[];
    byChannel: {
      channel: ForecastChannel;
      actual: number;
      forecast: number;
      wapePct: number | null;
    }[];
  };
}

export interface AccuracyFigures {
  actual: number;
  forecast: number;
  wapePct: number | null;
  actualAhtSec: number | null;
  forecastAhtSec: number | null;
}

/** one channel of a forecast against what was measured; unmeasured days are in no total, week or hour */
export interface ChannelAccuracy {
  channel: ForecastChannel;
  days: (AccuracyFigures & { dateLocal: string; measured: boolean })[];
  weeks: (AccuracyFigures & { startDate: string; measuredDays: number })[];
  hours: { hour: number; actual: number; forecast: number; daysOver: number; daysUnder: number }[];
  total: AccuracyFigures & { measuredDays: number; missingDays: number };
}

export interface ForecastAccuracyReport {
  forecast: Forecast;
  timezone: string;
  /** the last day compared; null while the first day has not passed */
  passedEnd: string | null;
  channels: ChannelAccuracy[];
}

export interface ForecastInput extends Partial<StaffingTargets> {
  groupId: string;
  name: string;
  startDate: string;
  weeks: number;
  channels: ForecastChannel[];
  historyWeeks?: number;
  profileId?: string | null;
}

export interface BulkSelectionInput {
  channels?: ForecastChannel[];
  fromDate: string;
  toDate: string;
  /** `HH:MM` in the site's time zone, on a quarter hour */
  fromLocal: string;
  /** exclusive; `24:00` is the end of the day */
  toLocal: string;
  /** 0 = Sunday; empty = every weekday */
  weekdays: number[];
}

export type BulkEditInput =
  | { kind: 'SCALE'; volumePct?: number; ahtPct?: number; selection: BulkSelectionInput }
  | { kind: 'SET'; volume?: number; ahtSec?: number; selection: BulkSelectionInput }
  | { kind: 'RESET'; selection: BulkSelectionInput };

export interface IntervalEdit {
  channel: ForecastChannel;
  intervalStart: string;
  volume?: number;
  ahtSec?: number;
}

export interface ScheduleStaffingInterval {
  intervalStart: string;
  minuteLocal: number;
  required: number;
  planned: number;
}

export interface ScheduleStaffingDay {
  dateLocal: string;
  requiredPeak: number;
  requiredIntervals: number;
  shortIntervals: number;
  coveragePct: number | null;
  minNet: number | null;
  projectedSlPct: number | null;
  intervals: ScheduleStaffingInterval[];
}

export interface ScheduleStaffing {
  scheduleId: string;
  timezone: string;
  forecasts: { id: string; name: string; groupId: string }[];
  groupsWithoutForecast: { id: string; name: string }[];
  days: ScheduleStaffingDay[];
}

export interface IntradayGroup {
  id: string;
  name: string;
  timezone: string;
}

export interface IntradayChannel {
  channel: ForecastChannel;
  slTargetPct: number;
  slThresholdSec: number;
  actual: number;
  forecastSoFar: number;
  actualAhtSec: number | null;
  forecastAhtSec: number | null;
  actualSlPct: number | null;
  forecastDay: number;
  expectedDay: number;
  intervals: {
    intervalStart: string;
    forecast: number;
    forecastAhtSec: number;
    /** null = not measured */
    actual: number | null;
    actualAhtSec: number | null;
    reforecast: number | null;
  }[];
}

export interface IntradayStaffing {
  intervalStart: string;
  minuteLocal: number;
  phase: 'PAST' | 'NOW' | 'AHEAD';
  requiredForecast: number;
  required: number;
  planned: number;
  /** null ahead of now */
  onFloor: number | null;
  net: number;
  projectedSlPct: number | null;
}

export interface IntradayGap {
  kind: 'SHORT' | 'OVER';
  startUtc: string;
  endUtc: string;
  /** the largest shortage, or the spare people every interval has */
  net: number;
  netMax: number;
  away: { userId: string; userName: string; activity: string; startUtc: string; endUtc: string }[];
  awayElsewhere: number;
}

/** #1278 today of one planning group against its forecast in use */
export interface IntradayView {
  group: IntradayGroup;
  /** the caller may open the forecasts page */
  canPlan: boolean;
  dateLocal: string;
  serverTime: string;
  measuredThrough: string | null;
  forecasts: { id: string; name: string }[];
  channelsWithoutForecast: ForecastChannel[];
  channels: IntradayChannel[];
  members: number;
  withShift: number;
  onFloorNow: number;
  staffing: IntradayStaffing[];
  gaps: IntradayGap[];
}

export class WfmApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly field?: string,
    readonly violations: Violation[] = [],
  ) {
    super(`WFM request failed (${status}${code ? ` ${code}` : ''})`);
  }
}

export interface WfmApi {
  laborRuleSets(): Promise<{ items: LaborRuleSet[] }>;
  createLaborRuleSet(input: { name: string; rules: LaborRules }): Promise<LaborRuleSet>;
  updateLaborRuleSet(
    id: string,
    input: { expectedVersion: number; name?: string; rules?: LaborRules },
  ): Promise<LaborRuleSet>;
  sites(): Promise<{ items: Site[] }>;
  createSite(input: {
    name: string;
    timezone: string;
    laborRuleSetId: string | null;
  }): Promise<Site>;
  updateSite(
    id: string,
    input: {
      expectedVersion: number;
      name?: string;
      timezone?: string;
      laborRuleSetId?: string | null;
      isActive?: boolean;
    },
  ): Promise<Site>;
  activityTypes(): Promise<{ items: ActivityType[] }>;
  createActivityType(input: ActivityTypeInput): Promise<ActivityType>;
  updateActivityType(code: string, input: ActivityTypePatch): Promise<ActivityType>;
  shiftTemplates(siteId: string): Promise<{ items: ShiftTemplate[] }>;
  createShiftTemplate(
    input: Omit<ShiftTemplate, 'id' | 'isActive' | 'version'>,
  ): Promise<ShiftTemplate>;
  updateShiftTemplate(
    id: string,
    input: Partial<Omit<ShiftTemplate, 'id' | 'siteId' | 'code' | 'version'>> & {
      expectedVersion: number;
    },
  ): Promise<ShiftTemplate>;
  agents(): Promise<{ items: AssignableAgent[] }>;
  schedules(siteId?: string): Promise<{ items: Schedule[] }>;
  createSchedule(input: {
    siteId: string;
    name: string;
    periodStart: string;
    periodEnd: string;
  }): Promise<Schedule>;
  schedule(id: string): Promise<ScheduleDetail>;
  setAssignments(id: string, changes: AssignmentChange[]): Promise<ScheduleDetail>;
  publish(id: string, expectedVersion: number): Promise<ScheduleDetail>;
  timeOffTypes(): Promise<{ items: TimeOffType[] }>;
  createTimeOffType(input: { code: string; name: string; isPaid: boolean }): Promise<TimeOffType>;
  setTimeOffTypeActive(code: string, isActive: boolean): Promise<TimeOffType>;
  timeOffRequests(status: TimeOffStatus | 'ALL'): Promise<{ items: TimeOffDecisionItem[] }>;
  decideTimeOff(
    id: string,
    decision: 'approve' | 'reject',
    input: { expectedVersion: number; note?: string },
  ): Promise<TimeOffDecisionItem>;
  adherence(from: string, to: string): Promise<{ items: AdherenceDay[] }>;
  adherenceSettings(): Promise<AdherenceSettings>;
  saveAdherenceSettings(
    input: Omit<AdherenceSettings, 'version'> & { expectedVersion: number | null },
  ): Promise<AdherenceSettings>;
  planningGroups(): Promise<{ items: PlanningGroup[] }>;
  createPlanningGroup(input: PlanningGroupInput & { siteId: string }): Promise<PlanningGroup>;
  updatePlanningGroup(
    groupId: string,
    input: Partial<PlanningGroupInput> & { expectedVersion: number; isActive?: boolean },
  ): Promise<PlanningGroup>;
  setGroupQueues(groupId: string, queueIds: string[]): Promise<PlanningGroup>;
  setGroupHours(groupId: string, hours: PlanningGroupHours[]): Promise<PlanningGroup>;
  groupMembers(groupId: string): Promise<{ items: GroupMember[] }>;
  addGroupMember(
    groupId: string,
    input: { userId: string; role: GroupMemberRole; startDate?: string; endDate?: string },
  ): Promise<GroupMember>;
  endGroupMember(
    groupId: string,
    memberId: string,
    endDate: string | null,
  ): Promise<{ member: GroupMember | null }>;
  /** queues and teams come from the tenant catalog; a caller without access to it gets an error */
  catalogQueues(): Promise<CatalogEntry[]>;
  catalogTeams(): Promise<CatalogEntry[]>;
  rtaBoard(filter: { groupId?: string; teamId?: string }): Promise<BoardView>;
  rtaTimeline(userId: string, date: string): Promise<TimelineView>;
  rtaAlerts(open: boolean): Promise<{ items: AlertView[] }>;
  acknowledgeAlert(alertId: string): Promise<AlertView>;
  rtaExceptions(
    from: string,
    to: string,
    status: ExceptionStatus | 'ALL',
  ): Promise<{ items: ExceptionView[] }>;
  createException(input: {
    userId: string;
    startUtc: string;
    endUtc: string;
    reason: string;
  }): Promise<ExceptionView>;
  decideException(
    exceptionId: string,
    input: { status: ExceptionStatus; reason?: string },
  ): Promise<ExceptionView>;
  forecastProfiles(): Promise<{ items: ForecastProfile[] }>;
  createForecastProfile(input: ForecastProfileInput): Promise<ForecastProfile>;
  updateForecastProfile(
    id: string,
    input: Partial<ForecastProfileInput> & { expectedVersion: number },
  ): Promise<ForecastProfile>;
  specialDays(groupId?: string): Promise<{ items: SpecialDay[] }>;
  createSpecialDay(input: SpecialDayInput): Promise<SpecialDay>;
  updateSpecialDay(
    id: string,
    input: Partial<Omit<SpecialDayInput, 'groupId' | 'dateLocal'>> & { expectedVersion: number },
  ): Promise<SpecialDay>;
  deleteSpecialDay(id: string, expectedVersion: number): Promise<{ id: string }>;
  historyImports(groupId: string): Promise<{ items: HistoryImport[] }>;
  /** the file goes as text/csv; the server keeps a record even when it refuses the file */
  importHistory(groupId: string, file: Blob): Promise<HistoryImport>;
  forecasts(groupId?: string): Promise<{ items: Forecast[] }>;
  createForecast(input: ForecastInput): Promise<ForecastDetail>;
  forecast(id: string): Promise<ForecastDetail>;
  forecastAccuracy(id: string): Promise<ForecastAccuracyReport>;
  updateForecast(
    id: string,
    input: Partial<StaffingTargets> & { name?: string; expectedVersion: number },
  ): Promise<ForecastDetail>;
  rerunForecast(id: string, expectedVersion: number): Promise<ForecastDetail>;
  editForecastIntervals(
    id: string,
    input: { expectedVersion: number; changes: IntervalEdit[] },
  ): Promise<ForecastDetail>;
  bulkEditForecast(
    id: string,
    input: BulkEditInput & { expectedVersion: number },
  ): Promise<ForecastDetail>;
  setForecastStatus(
    id: string,
    input: { expectedVersion: number; status: 'READY' | 'IN_USE' | 'ARCHIVED' },
  ): Promise<Forecast>;
  scheduleStaffing(scheduleId: string): Promise<ScheduleStaffing>;
  /** the planning groups the caller may open on the intraday page */
  intradayGroups(): Promise<{ items: IntradayGroup[] }>;
  intraday(groupId: string): Promise<IntradayView>;
}

export function createWfmApi(options: {
  baseUrl: string;
  accessToken(): string | undefined;
}): WfmApi {
  const root = `${options.baseUrl.replace(/\/$/, '')}/api/v1/wfm`;
  const catalogRoot = `${options.baseUrl.replace(/\/$/, '')}/api/v1/tenant-voice`;
  async function call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    base: string = root,
    signal?: AbortSignal,
  ): Promise<T> {
    const token = options.accessToken();
    if (!token) throw new WfmApiError(401);
    const response = await fetch(`${base}${path}`, {
      method,
      cache: 'no-store',
      ...(signal ? { signal } : {}),
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    return read<T>(response);
  }
  async function read<T>(response: Response): Promise<T> {
    if (!response.ok) {
      const failure = (await response.json().catch(() => undefined)) as
        { code?: unknown; field?: unknown; violations?: unknown } | undefined;
      throw new WfmApiError(
        response.status,
        typeof failure?.code === 'string' ? failure.code : undefined,
        typeof failure?.field === 'string' ? failure.field : undefined,
        Array.isArray(failure?.violations) ? (failure.violations as Violation[]) : [],
      );
    }
    return (await response.json()) as T;
  }
  const id = (value: string) => encodeURIComponent(value);
  /** every page of a tenant catalog list (the catalog pages by 20) */
  async function catalog(kind: 'queues' | 'teams'): Promise<CatalogEntry[]> {
    const entries: CatalogEntry[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 25; page += 1) {
      const result: { items: CatalogEntry[]; nextCursor?: string | null } = await call(
        'GET',
        kind === 'queues' ? `/queues?limit=20${cursor ? `&cursor=${id(cursor)}` : ''}` : '/teams',
        undefined,
        catalogRoot,
      );
      entries.push(...result.items.map((item) => ({ id: item.id, name: item.name })));
      cursor = result.nextCursor ?? null;
      if (!cursor) break;
    }
    return entries;
  }
  return {
    laborRuleSets: () => call('GET', '/labor-rule-sets'),
    createLaborRuleSet: (input) => call('POST', '/labor-rule-sets', input),
    updateLaborRuleSet: (ruleSetId, input) =>
      call('PATCH', `/labor-rule-sets/${id(ruleSetId)}`, input),
    sites: () => call('GET', '/sites'),
    createSite: (input) => call('POST', '/sites', input),
    updateSite: (siteId, input) => call('PATCH', `/sites/${id(siteId)}`, input),
    activityTypes: () => call('GET', '/activity-types'),
    createActivityType: (input) => call('POST', '/activity-types', input),
    shiftTemplates: (siteId) => call('GET', `/sites/${id(siteId)}/shift-templates`),
    createShiftTemplate: (input) => call('POST', '/shift-templates', input),
    updateShiftTemplate: (templateId, input) =>
      call('PATCH', `/shift-templates/${id(templateId)}`, input),
    agents: () => call('GET', '/agents'),
    schedules: (siteId) => call('GET', `/schedules${siteId ? `?siteId=${id(siteId)}` : ''}`),
    createSchedule: (input) => call('POST', '/schedules', input),
    schedule: (scheduleId) => call('GET', `/schedules/${id(scheduleId)}`),
    setAssignments: (scheduleId, changes) =>
      call('PUT', `/schedules/${id(scheduleId)}/assignments`, { changes }),
    publish: (scheduleId, expectedVersion) =>
      call('POST', `/schedules/${id(scheduleId)}/publish`, { expectedVersion }),
    timeOffTypes: () => call('GET', '/time-off-types'),
    createTimeOffType: (input) => call('POST', '/time-off-types', input),
    setTimeOffTypeActive: (code, isActive) =>
      call('PATCH', `/time-off-types/${id(code)}`, { isActive }),
    timeOffRequests: (status) => call('GET', `/time-off-requests?status=${id(status)}`),
    decideTimeOff: (requestId, decision, input) =>
      call('POST', `/time-off-requests/${id(requestId)}/${decision}`, input),
    adherence: (from, to) => call('GET', `/adherence?from=${id(from)}&to=${id(to)}`),
    adherenceSettings: () => call('GET', '/adherence-settings'),
    saveAdherenceSettings: (input) => call('PUT', '/adherence-settings', input),
    updateActivityType: (code, input) => call('PATCH', `/activity-types/${id(code)}`, input),
    planningGroups: () => call('GET', '/planning-groups'),
    createPlanningGroup: (input) => call('POST', '/planning-groups', input),
    updatePlanningGroup: (groupId, input) =>
      call('PATCH', `/planning-groups/${id(groupId)}`, input),
    setGroupQueues: (groupId, queueIds) =>
      call('PUT', `/planning-groups/${id(groupId)}/queues`, { queueIds }),
    setGroupHours: (groupId, hours) =>
      call('PUT', `/planning-groups/${id(groupId)}/hours`, { hours }),
    groupMembers: (groupId) => call('GET', `/planning-groups/${id(groupId)}/members`),
    addGroupMember: (groupId, input) =>
      call('POST', `/planning-groups/${id(groupId)}/members`, input),
    endGroupMember: (groupId, memberId, endDate) =>
      call('POST', `/planning-groups/${id(groupId)}/members/${id(memberId)}/end`, { endDate }),
    catalogQueues: () => catalog('queues'),
    catalogTeams: () => catalog('teams'),
    rtaBoard: ({ groupId, teamId }) => {
      const query = [
        groupId ? `groupId=${id(groupId)}` : '',
        teamId ? `teamId=${id(teamId)}` : '',
      ].filter(Boolean);
      return call('GET', `/rta${query.length ? `?${query.join('&')}` : ''}`);
    },
    rtaTimeline: (userId, date) =>
      call('GET', `/rta/users/${id(userId)}/timeline?date=${id(date)}`),
    rtaAlerts: (open) => call('GET', `/rta/alerts?open=${open}`),
    acknowledgeAlert: (alertId) => call('POST', `/rta/alerts/${id(alertId)}/acknowledge`, {}),
    rtaExceptions: (from, to, status) =>
      call('GET', `/rta/exceptions?from=${id(from)}&to=${id(to)}&status=${id(status)}`),
    createException: (input) => call('POST', '/rta/exceptions', input),
    decideException: (exceptionId, input) =>
      call('POST', `/rta/exceptions/${id(exceptionId)}/decide`, input),
    forecastProfiles: () => call('GET', '/forecast-profiles'),
    createForecastProfile: (input) => call('POST', '/forecast-profiles', input),
    updateForecastProfile: (profileId, input) =>
      call('PATCH', `/forecast-profiles/${id(profileId)}`, input),
    specialDays: (groupId) =>
      call('GET', `/special-days${groupId ? `?groupId=${id(groupId)}` : ''}`),
    createSpecialDay: (input) => call('POST', '/special-days', input),
    updateSpecialDay: (dayId, input) => call('PATCH', `/special-days/${id(dayId)}`, input),
    deleteSpecialDay: (dayId, expectedVersion) =>
      call('DELETE', `/special-days/${id(dayId)}`, { expectedVersion }),
    historyImports: (groupId) => call('GET', `/history-imports?groupId=${id(groupId)}`),
    importHistory: async (groupId, file) => {
      const token = options.accessToken();
      if (!token) throw new WfmApiError(401);
      const response = await fetch(`${root}/history-imports?groupId=${id(groupId)}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'text/csv' },
        body: file,
      });
      return read<HistoryImport>(response);
    },
    forecasts: (groupId) => call('GET', `/forecasts${groupId ? `?groupId=${id(groupId)}` : ''}`),
    createForecast: (input) => call('POST', '/forecasts', input),
    forecast: (forecastId) => call('GET', `/forecasts/${id(forecastId)}`),
    forecastAccuracy: (forecastId) => call('GET', `/forecasts/${id(forecastId)}/accuracy`),
    updateForecast: (forecastId, input) => call('PATCH', `/forecasts/${id(forecastId)}`, input),
    rerunForecast: (forecastId, expectedVersion) =>
      call('POST', `/forecasts/${id(forecastId)}/run`, { expectedVersion }),
    editForecastIntervals: (forecastId, input) =>
      call('POST', `/forecasts/${id(forecastId)}/intervals`, input),
    bulkEditForecast: (forecastId, input) =>
      call('POST', `/forecasts/${id(forecastId)}/bulk-edit`, input),
    setForecastStatus: (forecastId, input) =>
      call('POST', `/forecasts/${id(forecastId)}/status`, input),
    scheduleStaffing: (scheduleId) => call('GET', `/schedules/${id(scheduleId)}/staffing`),
    intradayGroups: () => call('GET', '/intraday/groups'),
    intraday: (groupId) =>
      // a read that never answers must fail, or the page would keep old numbers without saying so
      call('GET', `/intraday?groupId=${id(groupId)}`, undefined, root, AbortSignal.timeout(30_000)),
  };
}
