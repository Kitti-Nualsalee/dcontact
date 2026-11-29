/**
 * #1086 pure rules of the preview campaign page: reading the form, which status moves a campaign allows and how
 * an API error reads to the Supervisor. No React here.
 */
import {
  OutboundApiError,
  type CampaignSettings,
  type CampaignStatus,
  type Purpose,
} from './api.js';

export interface CampaignForm {
  name: string;
  ownerTeamId: string;
  queueId: string;
  purpose: Purpose;
  windowDays: number[];
  windowFrom: string;
  windowTo: string;
  timezone: string;
  maxAttempts: string;
  minGapMinutes: string;
}

export type FormField =
  'name' | 'ownerTeamId' | 'queueId' | 'windowDays' | 'windowTo' | 'maxAttempts' | 'minGapMinutes';

export const DEFAULT_FORM: CampaignForm = {
  name: '',
  ownerTeamId: '',
  queueId: '',
  purpose: 'SERVICE',
  windowDays: [1, 2, 3, 4, 5],
  windowFrom: '09:00',
  windowTo: '18:00',
  timezone: 'Asia/Bangkok',
  maxAttempts: '3',
  minGapMinutes: '60',
};

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const whole = (text: string, min: number, max: number) => {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= min && value <= max ? value : undefined;
};

/** the settings the API takes, or the fields to fix (checked again by the server) */
export function readForm(
  form: CampaignForm,
  nameMax: number,
):
  | { ok: true; settings: CampaignSettings & { queueId: string; ownerTeamId: string } }
  | { ok: false; fields: FormField[] } {
  const fields: FormField[] = [];
  const name = form.name.trim();
  if (!name || name.length > nameMax) fields.push('name');
  if (!form.ownerTeamId) fields.push('ownerTeamId');
  if (!form.queueId) fields.push('queueId');
  if (!form.windowDays.length) fields.push('windowDays');
  if (!TIME.test(form.windowFrom) || !TIME.test(form.windowTo) || form.windowTo <= form.windowFrom)
    fields.push('windowTo');
  const maxAttempts = whole(form.maxAttempts, 1, 10);
  if (maxAttempts === undefined) fields.push('maxAttempts');
  const minGapMinutes = whole(form.minGapMinutes, 5, 10_080);
  if (minGapMinutes === undefined) fields.push('minGapMinutes');
  if (fields.length) return { ok: false, fields };
  return {
    ok: true,
    settings: {
      name,
      ownerTeamId: form.ownerTeamId,
      queueId: form.queueId,
      purpose: form.purpose,
      windowDays: [...form.windowDays].sort((left, right) => left - right),
      windowFrom: form.windowFrom,
      windowTo: form.windowTo,
      timezone: form.timezone,
      maxAttempts: maxAttempts!,
      minGapMinutes: minGapMinutes!,
    },
  };
}

/** the status buttons a campaign shows; a finished campaign shows none */
export function nextStatuses(status: CampaignStatus): CampaignStatus[] {
  switch (status) {
    case 'DRAFT':
      return ['RUNNING', 'COMPLETED'];
    case 'RUNNING':
      return ['PAUSED', 'COMPLETED'];
    case 'PAUSED':
      return ['RUNNING', 'COMPLETED'];
    case 'COMPLETED':
      return [];
  }
}

export const editable = (status: CampaignStatus) => status === 'DRAFT' || status === 'PAUSED';

export type OutboundErrorKey =
  | 'signIn'
  | 'forbidden'
  | 'noTeam'
  | 'notFound'
  | 'queue'
  | 'contact'
  | 'customerNotAllowed'
  | 'notEditable'
  | 'statusNotAllowed'
  | 'changed'
  | 'invalid'
  | 'failed';

export function outboundErrorKey(error: unknown): OutboundErrorKey {
  if (!(error instanceof OutboundApiError)) return 'failed';
  if (error.status === 401) return 'signIn';
  switch (error.code) {
    case 'FORBIDDEN':
      return 'forbidden';
    case 'TEAM_REQUIRED':
      return 'noTeam';
    case 'CAMPAIGN_NOT_FOUND':
      return 'notFound';
    case 'QUEUE_NOT_VOICE':
      return 'queue';
    case 'CONTACT_NOT_FOUND':
      return 'contact';
    case 'CUSTOMER_NOT_ALLOWED':
      return 'customerNotAllowed';
    case 'CAMPAIGN_NOT_EDITABLE':
      return 'notEditable';
    case 'STATUS_NOT_ALLOWED':
      return 'statusNotAllowed';
    case 'VERSION_CONFLICT':
      return 'changed';
    case 'INVALID_INPUT':
      return 'invalid';
    default:
      return error.status === 403 ? 'forbidden' : 'failed';
  }
}
