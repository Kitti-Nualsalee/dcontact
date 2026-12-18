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
