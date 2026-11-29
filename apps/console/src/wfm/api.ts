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

export interface ActivityType {
  code: string;
  name: string;
  isPaid: boolean;
  isProductive: boolean;
  builtIn: boolean;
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
  }[];
}

export interface AdherenceSettings {
  graceSec: number;
  exceptionMinSec: number;
  version: number | null;
  reasonMap: { reasonCode: string; activityCode: string }[];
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
  createActivityType(input: Omit<ActivityType, 'builtIn'>): Promise<ActivityType>;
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
}

export function createWfmApi(options: {
  baseUrl: string;
  accessToken(): string | undefined;
}): WfmApi {
  const root = `${options.baseUrl.replace(/\/$/, '')}/api/v1/wfm`;
  async function call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const token = options.accessToken();
    if (!token) throw new WfmApiError(401);
    const response = await fetch(`${root}${path}`, {
      method,
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    });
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
  };
}
