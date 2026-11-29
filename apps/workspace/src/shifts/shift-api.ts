import { AgentApiError } from '../agent-api-error.js';

/** #1073: the Agent's own published shifts — the call behind `GET /api/v1/wfm/my-shifts`. */
export interface MyShiftSegment {
  activity: string;
  startUtc: string;
  endUtc: string;
}

export interface MyShift {
  id: string;
  siteId: string;
  siteName: string;
  /** IANA zone of the site the shift belongs to */
  timezone: string;
  /** the date of the shift on the site's calendar */
  dateLocal: string;
  startUtc: string;
  endUtc: string;
  templateCode: string;
  segments: MyShiftSegment[];
  /** #1080 approved time off covers this shift; the planner still has to change it */
  onTimeOff?: boolean;
}

export interface MyShiftList {
  items: MyShift[];
  serverTime: string;
}

export interface TimeOffType {
  code: string;
  name: string;
  isPaid: boolean;
  isActive: boolean;
  builtIn: boolean;
}

export type TimeOffStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

/** #1080 the Agent's own time-off request; dates and times are the Agent's wall clock */
export interface TimeOffRequest {
  id: string;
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
}

export interface TimeOffInput {
  typeCode: string;
  startDate: string;
  endDate: string;
  startLocal?: string;
  endLocal?: string;
  note?: string;
}

/** an API refusal with the field the server pointed at */
export class ShiftApiError extends AgentApiError {
  constructor(
    status: number,
    code: string,
    readonly field?: string,
  ) {
    super(status, code);
  }
}

/** #1080 one day of the Agent's own adherence, computed by the WFM service */
export interface MyAdherenceDay {
  siteName: string;
  dateLocal: string;
  adherencePct: number | null;
  conformancePct: number | null;
  exceptions: { startUtc: string; endUtc: string }[];
}

export interface ShiftApi {
  myShifts(): Promise<MyShiftList>;
  myAdherence(): Promise<{ items: MyAdherenceDay[] }>;
  timeOffTypes(): Promise<{ items: TimeOffType[] }>;
  myTimeOff(): Promise<{ items: TimeOffRequest[] }>;
  requestTimeOff(input: TimeOffInput): Promise<TimeOffRequest>;
  cancelTimeOff(id: string, expectedVersion: number): Promise<TimeOffRequest>;
}

type Send = (path: string, init: RequestInit) => Promise<Response>;

export function createShiftApi(send: Send): ShiftApi {
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await send(`/api/v1/wfm${path}`, { ...init, cache: 'no-store' });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const failure = (body ?? {}) as { code?: unknown; field?: unknown };
      throw new ShiftApiError(
        response.status,
        typeof failure.code === 'string' ? failure.code : 'REQUEST_FAILED',
        typeof failure.field === 'string' ? failure.field : undefined,
      );
    }
    if (!body || typeof body !== 'object') throw new Error('Invalid shift response');
    return body as T;
  }
  const post = <T>(path: string, body: unknown) =>
    call<T>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return {
    async myShifts() {
      const list = await call<MyShiftList>('/my-shifts');
      if (!Array.isArray(list.items)) throw new Error('Invalid shift response');
      return list;
    },
    myAdherence: () => call('/my-adherence'),
    timeOffTypes: () => call('/time-off-types'),
    myTimeOff: () => call('/my-time-off'),
    requestTimeOff: (input) => post('/my-time-off', input),
    cancelTimeOff: (id, expectedVersion) =>
      post(`/my-time-off/${encodeURIComponent(id)}/cancel`, { expectedVersion }),
  };
}
