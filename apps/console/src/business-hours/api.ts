/**
 * #1214: Console client of `/api/v1/business-hours` (schedules and the closure sets they observe).
 *
 * Tenant and actor come from the bearer token the gateway has verified. The API decides who may write on
 * every request; `canEdit` in the list only says which controls to show.
 */

export interface WeeklyWindow {
  /** 0 = Sunday … 6 = Saturday */
  day: number;
  /** `HH:mm` in the schedule's time zone */
  open: string;
  /** `HH:mm` or `24:00`; not after `open` = the window runs past midnight */
  close: string;
}

export type ScheduleStatus = 'DRAFT' | 'ACTIVE';

export interface Schedule {
  id: string;
  name: string;
  timezone: string;
  weekly: WeeklyWindow[];
  status: ScheduleStatus;
  closureSetId: string | null;
  updatedAt: string;
  /** flows whose published version reads this schedule, and voice queues that follow it */
  usedBy: { id: string; name: string; kind?: 'FLOW' | 'QUEUE' }[];
  /** what the schedule answers right now, whatever its status */
  open: boolean;
  /** when that answer changes next; `null` when it does not change within 60 days */
  changesAt: string | null;
}

export interface Closure {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  /** `null` together with `endTime` = whole business days */
  startTime: string | null;
  endTime: string | null;
  recursYearly: boolean;
}

export type ClosureInput = Omit<Closure, 'id'>;

export interface ClosureSet {
  id: string;
  name: string;
  updatedAt: string;
  closures: Closure[];
  /** schedules that observe this set */
  usedBy: { id: string; name: string }[];
}

export interface BusinessHoursList {
  canEdit: boolean;
  defaultTimezone: string;
  limits: {
    schedules: number;
    closureSets: number;
    closuresPerSet: number;
    windowsPerSchedule: number;
  };
  schedules: Schedule[];
  closureSets: ClosureSet[];
}

export interface ScheduleInput {
  name: string;
  timezone: string;
  weekly: WeeklyWindow[];
  status: ScheduleStatus;
  closureSetId: string | null;
}

export interface ClosureSetInput {
  name: string;
  closures: ClosureInput[];
}

export class BusinessHoursApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly field?: string,
  ) {
    super(code ?? `business hours API failed with HTTP ${status}`);
    this.name = 'BusinessHoursApiError';
  }
}

export interface Saved {
  id: string;
  updatedAt: string;
}

export interface BusinessHoursApi {
  list(): Promise<BusinessHoursList>;
  createSchedule(input: ScheduleInput): Promise<Saved>;
  saveSchedule(schedule: Schedule, input: ScheduleInput): Promise<Saved>;
  removeSchedule(schedule: Schedule): Promise<void>;
  createClosureSet(input: ClosureSetInput): Promise<Saved>;
  saveClosureSet(set: ClosureSet, input: ClosureSetInput): Promise<Saved>;
  removeClosureSet(set: ClosureSet): Promise<void>;
}

const BASE = '/api/v1/business-hours';

export function createBusinessHoursApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): BusinessHoursApi {
  const request = input.fetch ?? globalThis.fetch;
  const call = async <T>(
    path: string,
    init: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {},
  ): Promise<T> => {
    const token = input.accessToken();
    if (!token) throw new BusinessHoursApiError(401, 'AUTHORIZATION_CONTEXT_UNAVAILABLE');
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await request(`${input.baseUrl.replace(/\/$/, '')}${BASE}${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      throw new BusinessHoursApiError(0, 'NETWORK');
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => undefined)) as
        { code?: string; field?: string } | undefined;
      throw new BusinessHoursApiError(response.status, payload?.code, payload?.field);
    }
    return (await response.json().catch(() => undefined)) as T;
  };
  const id = (value: string) => `/${encodeURIComponent(value)}`;
  return {
    list: () => call<BusinessHoursList>(''),
    createSchedule: (body) => call<Saved>('', { method: 'POST', body }),
    saveSchedule: (schedule, body) =>
      call<Saved>(id(schedule.id), {
        method: 'PUT',
        body: { ...body, expectedUpdatedAt: schedule.updatedAt },
      }),
    removeSchedule: async (schedule) => {
      await call(id(schedule.id), {
        method: 'DELETE',
        body: { expectedUpdatedAt: schedule.updatedAt },
      });
    },
    createClosureSet: (body) => call<Saved>('/closure-sets', { method: 'POST', body }),
    saveClosureSet: (set, body) =>
      call<Saved>(`/closure-sets${id(set.id)}`, {
        method: 'PUT',
        body: { ...body, expectedUpdatedAt: set.updatedAt },
      }),
    removeClosureSet: async (set) => {
      await call(`/closure-sets${id(set.id)}`, {
        method: 'DELETE',
        body: { expectedUpdatedAt: set.updatedAt },
      });
    },
  };
}
