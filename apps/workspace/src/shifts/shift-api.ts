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
}

export interface MyShiftList {
  items: MyShift[];
  serverTime: string;
}

export interface ShiftApi {
  myShifts(): Promise<MyShiftList>;
}

type Send = (path: string, init: RequestInit) => Promise<Response>;

export function createShiftApi(send: Send): ShiftApi {
  return {
    async myShifts() {
      const response = await send('/api/v1/wfm/my-shifts', { cache: 'no-store' });
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const code =
          body && typeof body === 'object' && 'code' in body && typeof body.code === 'string'
            ? body.code
            : 'REQUEST_FAILED';
        throw new AgentApiError(response.status, code);
      }
      if (!body || typeof body !== 'object' || !Array.isArray((body as MyShiftList).items))
        throw new Error('Invalid shift response');
      return body as MyShiftList;
    },
  };
}
