/**
 * The shared contract test of `dc.participant.v1` (ADR-042 §10): every kind of participant (the
 * simulator, an outside bot behind HTTP, later our own bot) must pass the same scenarios, the way
 * every ASR provider of QM passes one suite.
 *
 * `send` performs one request and returns the parsed JSON body (null for an empty answer).
 */
import {
  PARTICIPANT_PROTOCOL,
  parseParticipantReply,
  type ParticipantRequestV1,
} from './participant.js';

export interface ContractFinding {
  readonly scenario: string;
  readonly problem: string;
}

export type ParticipantSend = (request: ParticipantRequestV1) => Promise<unknown>;

function request(
  sessionId: string,
  turn: number,
  event: ParticipantRequestV1['event'],
  extra: Partial<ParticipantRequestV1> = {},
): ParticipantRequestV1 {
  return {
    protocol: PARTICIPANT_PROTOCOL,
    sessionId,
    interactionId: `contract-${sessionId}`,
    channel: 'WEBCHAT',
    turn,
    event,
    language: 'en',
    deadlineMs: 10_000,
    ...extra,
  };
}

/** Runs every scenario and returns what failed; an empty list means the participant passes. */
export async function checkParticipantContract(
  send: ParticipantSend,
  options: { sessionPrefix?: string; sampleText?: string } = {},
): Promise<ContractFinding[]> {
  const findings: ContractFinding[] = [];
  const prefix = options.sessionPrefix ?? 'contract';
  const sessionId = `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
  const attempt = async (scenario: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      findings.push({
        scenario,
        problem: error instanceof Error ? error.message : String(error),
      });
    }
  };

  let startReply: unknown;
  await attempt('start returns a valid reply for the same session and turn', async () => {
    startReply = await send(request(sessionId, 1, 'start', { inputs: { customerName: 'Test' } }));
    const parsed = parseParticipantReply(startReply, { sessionId, turn: 1 });
    if (!parsed.ok) throw new Error(`${parsed.error}: ${parsed.detail}`);
  });

  await attempt('the same turn sent again gets the same answer', async () => {
    const again = await send(request(sessionId, 1, 'start', { inputs: { customerName: 'Test' } }));
    const first = parseParticipantReply(startReply, { sessionId, turn: 1 });
    const second = parseParticipantReply(again, { sessionId, turn: 1 });
    if (!first.ok || !second.ok) throw new Error('a repeated turn did not return a valid reply');
    if (JSON.stringify(first.reply) !== JSON.stringify(second.reply))
      throw new Error('a repeated turn returned a different reply');
  });

  await attempt('a customer message returns a valid reply for turn 2', async () => {
    const reply = await send(
      request(sessionId, 2, 'message', {
        message: { type: 'text', text: options.sampleText ?? 'hello' },
      }),
    );
    const parsed = parseParticipantReply(reply, { sessionId, turn: 2 });
    if (!parsed.ok) throw new Error(`${parsed.error}: ${parsed.detail}`);
  });

  await attempt('end is accepted', async () => {
    await send(request(sessionId, 3, 'end', { reason: 'FLOW_STOPPED' }));
  });

  return findings;
}

/** One request to a voice bot: the HTTP status and the parsed JSON body (null for an empty answer). */
export type VoiceParticipantSend = (
  request: ParticipantRequestV1,
) => Promise<{ readonly status: number; readonly body: unknown }>;

/**
 * #1365 the contract of a voice bot (`VOICE_SIP`): it takes `start` with HTTP 202 and nothing else, talks on the SIP
 * call the host places to it, then sends one final reply (`resolved` or `handoff`) to `replyUrl`. A `continue` has
 * no turn to go on to, and a 200 with a final reply ends the step before the bot is ever called.
 */
export async function checkVoiceParticipantContract(
  send: VoiceParticipantSend,
  options: { sessionPrefix?: string; replyUrl?: string } = {},
): Promise<ContractFinding[]> {
  const findings: ContractFinding[] = [];
  const sessionId = `${options.sessionPrefix ?? 'contract-voice'}-${Math.random().toString(36).slice(2, 10)}`;
  const start = request(sessionId, 1, 'start', {
    channel: 'VOICE',
    inputs: { customerName: 'Test' },
    replyUrl: options.replyUrl ?? 'https://dcontact.example/api/v1/flow-callbacks/contract',
  });
  const attempt = async (scenario: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      findings.push({ scenario, problem: error instanceof Error ? error.message : String(error) });
    }
  };
  const taken = async () => {
    const { status, body } = await send(start);
    if (status !== 202)
      throw new Error(
        `answered ${status}${body && typeof body === 'object' && 'status' in body ? ` with ${String((body as { status: unknown }).status)}` : ''}, not 202`,
      );
  };
  await attempt('start is taken with HTTP 202, to be called and to report later', taken);
  await attempt('the same start sent again is taken again', taken);
  await attempt('end is accepted', async () => {
    const { status } = await send(
      request(sessionId, 2, 'end', { channel: 'VOICE', reason: 'FLOW_STOPPED' }),
    );
    if (status < 200 || status >= 300) throw new Error(`answered ${status}`);
  });
  return findings;
}
