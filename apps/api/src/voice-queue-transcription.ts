/** AM2.4 (#1259): whether the recorded calls of a managed queue are transcribed, and in which language. */

/** the languages an Admin can choose; the ASR provider gets the value as its language hint */
export const TRANSCRIPTION_LANGUAGES = ['th-TH', 'en-US'] as const;

export interface QueueTranscription {
  /** MANUAL is a legacy value: no screen asks for the transcript of a single call */
  mode: 'OFF' | 'AUTOMATIC' | 'MANUAL';
  language: string;
}

/**
 * Per deployment, off by default: on only where the QM worker runs, so that an Admin cannot turn on a
 * transcription that never comes. A queue that already has it keeps it and can always turn it off.
 */
export function resolveQmTranscription(env: NodeJS.ProcessEnv): boolean {
  const value = env.QM_TRANSCRIPTION;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  throw new Error('QM_TRANSCRIPTION must be "on" or "off"');
}

export function parseQueueTranscription(
  raw: unknown,
  invalid: (field: string) => never,
): { mode: 'OFF' | 'AUTOMATIC'; language: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('transcription');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'mode' && key !== 'language'))
    invalid('transcription');
  if (value.mode !== 'OFF' && value.mode !== 'AUTOMATIC') invalid('transcription.mode');
  if (!TRANSCRIPTION_LANGUAGES.some((language) => language === value.language))
    invalid('transcription.language');
  return { mode: value.mode as 'OFF' | 'AUTOMATIC', language: value.language as string };
}
