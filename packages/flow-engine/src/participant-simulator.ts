/**
 * `SIMULATOR` participant (ADR-042 §10): a scripted bot for trying a flow and for the shared
 * contract test. It answers from the request alone, so the same turn always gets the same answer.
 */
import type { FlowScalar } from './document.js';
import {
  PARTICIPANT_PROTOCOL,
  parseParticipantReply,
  type ParticipantMessage,
  type ParticipantReplyV1,
  type ParticipantRequestV1,
  type ParticipantStatus,
} from './participant.js';
import { normalizeAnswer } from './text.js';

export interface SimulatorAnswer {
  readonly status: ParticipantStatus;
  readonly text: string;
  readonly quickReplies?: readonly string[];
  readonly outputs?: Readonly<Record<string, FlowScalar>>;
  readonly handoffSummary?: string;
}

export interface SimulatorRule extends SimulatorAnswer {
  /** words or phrases; the rule applies when the customer's message contains one of them */
  readonly match: readonly string[];
}

export interface SimulatorScript {
  readonly greeting: SimulatorAnswer;
  readonly rules: readonly SimulatorRule[];
  /** the answer when no rule matches */
  readonly fallback: SimulatorAnswer;
}

export const SIMULATOR_LIMITS = Object.freeze({ rules: 30, matchWords: 10, matchLength: 50 });

function answer(request: ParticipantRequestV1, source: SimulatorAnswer): ParticipantReplyV1 {
  const messages: ParticipantMessage[] = source.quickReplies?.length
    ? [{ type: 'quickReplies', text: source.text, options: source.quickReplies }]
    : [{ type: 'text', text: source.text }];
  return {
    sessionId: request.sessionId,
    turn: request.turn,
    status: source.status,
    messages,
    ...(source.outputs ? { outputs: source.outputs } : {}),
    ...(source.handoffSummary
      ? { handoff: { reason: 'simulator', summary: source.handoffSummary } }
      : {}),
  };
}

/** The simulator's answer to one request; `end` gets an empty acknowledgement (null). */
export function simulateParticipant(
  script: SimulatorScript,
  request: ParticipantRequestV1,
): ParticipantReplyV1 | null {
  if (request.event === 'end') return null;
  if (request.event === 'start') return answer(request, script.greeting);
  const said = normalizeAnswer(request.message?.text ?? '');
  const rule = script.rules.find((candidate) =>
    candidate.match.some((word) => {
      const wanted = normalizeAnswer(word);
      return wanted.length > 0 && said.includes(wanted);
    }),
  );
  return answer(request, rule ?? script.fallback);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks a script written by an admin. An answer is valid when the reply it produces passes
 * `parseParticipantReply`, so the simulator can never send what an outside bot may not.
 */
export function parseSimulatorScript(
  raw: unknown,
): { ok: true; script: SimulatorScript } | { ok: false; path: string; detail: string } {
  const probe: ParticipantRequestV1 = {
    protocol: PARTICIPANT_PROTOCOL,
    sessionId: 'check',
    interactionId: 'check',
    channel: 'WEBCHAT',
    turn: 1,
    event: 'start',
    language: 'th',
    deadlineMs: 1000,
  };
  const checkAnswer = (value: unknown, path: string): string | undefined => {
    if (!isRecord(value)) return `${path} must be an object`;
    const source = value as unknown as SimulatorAnswer;
    if (source.handoffSummary !== undefined && typeof source.handoffSummary !== 'string')
      return `${path}.handoffSummary must be text`;
    if (source.quickReplies !== undefined && !Array.isArray(source.quickReplies))
      return `${path}.quickReplies must be a list`;
    const parsed = parseParticipantReply(answer(probe, source), { sessionId: 'check', turn: 1 });
    return parsed.ok ? undefined : `${path}: ${parsed.detail}`;
  };
  if (!isRecord(raw)) return { ok: false, path: '', detail: 'script must be an object' };
  const greeting = checkAnswer(raw.greeting, 'greeting');
  if (greeting) return { ok: false, path: 'greeting', detail: greeting };
  const fallback = checkAnswer(raw.fallback, 'fallback');
  if (fallback) return { ok: false, path: 'fallback', detail: fallback };
  if (!Array.isArray(raw.rules) || raw.rules.length > SIMULATOR_LIMITS.rules)
    return {
      ok: false,
      path: 'rules',
      detail: `rules must be a list of at most ${SIMULATOR_LIMITS.rules}`,
    };
  for (const [index, rule] of raw.rules.entries()) {
    const path = `rules[${index}]`;
    const problem = checkAnswer(rule, path);
    if (problem) return { ok: false, path, detail: problem };
    const match = (rule as Record<string, unknown>).match;
    if (
      !Array.isArray(match) ||
      match.length < 1 ||
      match.length > SIMULATOR_LIMITS.matchWords ||
      match.some(
        (word) =>
          typeof word !== 'string' || !word.trim() || word.length > SIMULATOR_LIMITS.matchLength,
      )
    )
      return {
        ok: false,
        path: `${path}.match`,
        detail: `match must list 1-${SIMULATOR_LIMITS.matchWords} words`,
      };
  }
  return { ok: true, script: raw as unknown as SimulatorScript };
}

/** A script for trying a flow: answers, offers choices and hands over when asked. */
export function sampleSimulatorScript(): SimulatorScript {
  return {
    greeting: {
      status: 'continue',
      text: 'Hi, I am the assistant. What can I help with?',
      quickReplies: ['Order status', 'Talk to a person'],
    },
    rules: [
      {
        match: ['order'],
        status: 'resolved',
        text: 'Your order is on the way.',
        outputs: { intent: 'order_status' },
      },
      {
        match: ['person', 'agent', 'human'],
        status: 'handoff',
        text: 'Connecting you to our team.',
        outputs: { intent: 'agent' },
        handoffSummary: 'Customer asked for a person.',
      },
    ],
    fallback: {
      status: 'continue',
      text: 'Sorry, I did not get that. You can ask about an order or a person.',
    },
  };
}
