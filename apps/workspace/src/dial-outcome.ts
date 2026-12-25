/** #1359: how a call the Agent dialled ended, as the server says it, for the Agent and for the host of an embed */
import type { DialOutcome } from '@d-contact/dphone-embed';
import type { AgentWorkspaceApi } from './agent-api.js';

export type { DialOutcome };

/** the Agent is not left without a word for longer than this when the server is slow */
const OUTCOME_WAIT_MS = 2_000;

const KNOWN: Record<string, DialOutcome> = {
  NO_ANSWER: 'no_answer',
  BUSY: 'busy',
  UNREACHABLE: 'unreachable',
  CANCELLED: 'cancelled',
};

/** never fails: without an answer the call simply was not connected */
export async function readDialOutcome(
  api: Pick<AgentWorkspaceApi, 'dialOutcome'> | undefined,
  interactionId: string,
  waitMs = OUTCOME_WAIT_MS,
): Promise<DialOutcome> {
  if (!api?.dialOutcome) return 'not_connected';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    const outcome = await Promise.race([api.dialOutcome(interactionId), late]);
    return (outcome && KNOWN[outcome]) || 'not_connected';
  } catch {
    return 'not_connected';
  } finally {
    clearTimeout(timer);
  }
}

/** key in the `dphone` catalog; `number` is the only value it takes */
export function dialOutcomeKey(outcome: DialOutcome) {
  switch (outcome) {
    case 'no_answer':
      return 'dial.noAnswer' as const;
    case 'busy':
      return 'dial.busy' as const;
    case 'unreachable':
      return 'dial.unreachable' as const;
    default:
      return 'dial.notConnected' as const;
  }
}
