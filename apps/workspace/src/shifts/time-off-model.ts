/** #1080 pure rules of the Agent's time-off panel: the form, what the API answered, and what is still open. */
import { AgentApiError } from '../agent-api-error.js';
import { ShiftApiError, type TimeOffInput, type TimeOffRequest } from './shift-api.js';

export interface TimeOffForm {
  typeCode: string;
  startDate: string;
  endDate: string;
  partOfDay: boolean;
  startLocal: string;
  endLocal: string;
  note: string;
}

export type TimeOffFormProblem = 'type' | 'startDate' | 'endDate' | 'startLocal' | 'endLocal';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** the request to send, or the first field that cannot be used; the server checks everything again */
export function timeOffInput(
  form: TimeOffForm,
): { input: TimeOffInput } | { problem: TimeOffFormProblem } {
  if (!form.typeCode) return { problem: 'type' };
  if (!DATE.test(form.startDate)) return { problem: 'startDate' };
  const endDate = form.partOfDay ? form.startDate : form.endDate;
  if (!DATE.test(endDate) || endDate < form.startDate) return { problem: 'endDate' };
  if (form.partOfDay) {
    if (!TIME.test(form.startLocal)) return { problem: 'startLocal' };
    if (!TIME.test(form.endLocal) || form.endLocal <= form.startLocal)
      return { problem: 'endLocal' };
  }
  const note = form.note.trim();
  return {
    input: {
      typeCode: form.typeCode,
      startDate: form.startDate,
      endDate,
      ...(form.partOfDay ? { startLocal: form.startLocal, endLocal: form.endLocal } : {}),
      ...(note ? { note } : {}),
    },
  };
}

export type TimeOffErrorKey =
  | 'overlap'
  | 'tooFarBack'
  | 'typeInactive'
  | 'invalid'
  | 'changed'
  | 'notOpen'
  | 'forbidden'
  | 'failed';

export function timeOffErrorKey(error: unknown): { key: TimeOffErrorKey; field?: string } {
  if (!(error instanceof AgentApiError)) return { key: 'failed' };
  const field = error instanceof ShiftApiError ? error.field : undefined;
  switch (error.code) {
    case 'TIME_OFF_OVERLAP':
      return { key: 'overlap', field };
    case 'TIME_OFF_TOO_FAR_BACK':
      return { key: 'tooFarBack', field };
    case 'TIME_OFF_TYPE_INACTIVE':
    case 'TIME_OFF_TYPE_NOT_FOUND':
      return { key: 'typeInactive', field };
    case 'INVALID_INPUT':
      return { key: 'invalid', field };
    case 'VERSION_CONFLICT':
      return { key: 'changed' };
    case 'TIME_OFF_NOT_OPEN':
    case 'TIME_OFF_NOT_FOUND':
      return { key: 'notOpen' };
    case 'FORBIDDEN':
      return { key: 'forbidden' };
    default:
      return { key: 'failed' };
  }
}

/** pending and approved first by start date, then the rest newest first */
export function orderRequests(items: readonly TimeOffRequest[]): TimeOffRequest[] {
  const open = (item: TimeOffRequest) => item.status === 'PENDING' || item.status === 'APPROVED';
  return [...items].sort((left, right) => {
    if (open(left) !== open(right)) return open(left) ? -1 : 1;
    return open(left)
      ? left.startDate.localeCompare(right.startDate)
      : right.startDate.localeCompare(left.startDate);
  });
}

export const canCancel = (item: TimeOffRequest) =>
  item.status === 'PENDING' || item.status === 'APPROVED';
