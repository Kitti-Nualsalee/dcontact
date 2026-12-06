import { AgentApiError } from '../agent-api-error.js';
import type { PreviewRecord } from './preview-api.js';

export type PreviewErrorKey =
  | 'notDialable'
  | 'changed'
  | 'gone'
  | 'noSession'
  | 'notReady'
  | 'voiceDown'
  | 'campaignStopped'
  | 'noTeam'
  | 'notAllowed'
  | 'externalDisabled'
  | 'numberNotAllowed'
  | 'failed';

/** maps an API error to the message the Agent sees */
export function previewErrorKey(error: unknown): PreviewErrorKey {
  if (!(error instanceof AgentApiError)) return 'failed';
  switch (error.code) {
    case 'NUMBER_NOT_DIALABLE':
    case 'NUMBER_NOT_FOUND':
      return 'notDialable';
    case 'EXTERNAL_DIALING_DISABLED':
      return 'externalDisabled';
    case 'NUMBER_NOT_ALLOWED':
      return 'numberNotAllowed';
    case 'VERSION_CONFLICT':
    case 'NOT_HELD':
      return 'changed';
    case 'RECORD_NOT_FOUND':
      return 'gone';
    case 'NO_WORK_SESSION':
      return 'noSession';
    case 'AGENT_NOT_AVAILABLE':
      return 'notReady';
    case 'VOICE_NOT_READY':
      return 'voiceDown';
    case 'STATUS_NOT_ALLOWED':
      return 'campaignStopped';
    case 'TEAM_REQUIRED':
      return 'noTeam';
    case 'CUSTOMER_NOT_ALLOWED':
      return 'notAllowed';
    default:
      return 'failed';
  }
}

/** #1129: why no number of the record can be called (the message replaces `preview.noDialable`) */
export function noDialableKey(
  record: PreviewRecord,
): 'noDialable' | 'noDialableExternalDisabled' | 'noDialableNotAllowed' {
  const reasons = record.numbers.map((number) => number.blockedReason);
  if (reasons.includes('EXTERNAL_DIALING_DISABLED')) return 'noDialableExternalDisabled';
  if (reasons.includes('NUMBER_NOT_ALLOWED')) return 'noDialableNotAllowed';
  return 'noDialable';
}

/** the numbers that can be called now; the first is chosen unless the Agent picks another */
export function dialableNumbers(record: PreviewRecord) {
  return record.numbers.filter((number) => number.dialable);
}

/** a record in a call no longer takes commands from the panel: it waits for the call and its result */
export function inCall(record: PreviewRecord | null): boolean {
  return record?.status === 'DIALING' || record?.status === 'CONNECTED';
}
