/**
 * `dc.participant.v1`: how a flow hands a conversation to an automation participant (a bot, an
 * AI agent, a virtual agent) and takes it back (ADR-042 §10, plan §5.9).
 *
 * The flow sends one request per turn: `start` with the inputs the BOT node lists, `message` with
 * what the customer typed, `end` when the flow stops the session itself. The participant answers
 * each turn with messages for the customer and a status. Only the flow chooses where the work goes
 * next: a participant returns a result and suggestions (`outputs`), never a queue.
 *
 * This module is pure and runs in the browser too (the Designer's simulator): no Buffer, no crypto.
 * Signing, sending and the callback are the host's job.
 */
import { FLOW_LIMITS, type FlowLanguage, type FlowScalar } from './document.js';

export const PARTICIPANT_PROTOCOL = 'dc.participant.v1' as const;

export type ParticipantEventKind = 'start' | 'message' | 'end';

export type ParticipantStatus = 'continue' | 'resolved' | 'handoff' | 'failed';

export interface ParticipantRequestV1 {
  readonly protocol: typeof PARTICIPANT_PROTOCOL;
  /** stable for the whole session; with `turn` it is the idempotency key of a request */
  readonly sessionId: string;
  readonly interactionId: string;
  readonly channel: string;
  /** 1 for `start`, then one more per request */
  readonly turn: number;
  readonly event: ParticipantEventKind;
  readonly language: FlowLanguage;
  /** `start` only: the values the BOT node sends, sensitive ones only when allowed one by one */
  readonly inputs?: Readonly<Record<string, FlowScalar>>;
  /** `message` only */
  readonly message?: { readonly type: 'text'; readonly text: string };
  /** `end` only: why the flow stopped the session */
  readonly reason?: ParticipantEndReason;
  /** how long the flow waits for this turn's answer */
  readonly deadlineMs: number;
  /**
   * where an outside participant may send its reply later, after answering this request with HTTP 202
   * (signed like the request); absent when the host takes no late replies
   */
  readonly replyUrl?: string;
}

export type ParticipantEndReason = 'TIMEOUT' | 'MAX_TURNS' | 'CUSTOMER_LEFT' | 'FLOW_STOPPED';

export type ParticipantMessage =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'quickReplies'; readonly text: string; readonly options: readonly string[] };

export interface ParticipantReplyV1 {
  readonly sessionId: string;
  readonly turn: number;
  readonly status: ParticipantStatus;
  readonly messages: readonly ParticipantMessage[];
  /** values the flow may use; only names the BOT node declares are taken */
  readonly outputs?: Readonly<Record<string, FlowScalar>>;
  readonly handoff?: { readonly reason?: string; readonly summary?: string };
  /** knowledge sources and confidence are kept for reports, not used for routing */
  readonly sources?: readonly { readonly articleId?: string; readonly title?: string }[];
  readonly confidence?: number;
}

export const PARTICIPANT_LIMITS = Object.freeze({
  messagesPerTurn: 5,
  textLength: FLOW_LIMITS.textLength,
  quickReplyOptions: FLOW_LIMITS.quickReplyOptions,
  quickReplyLabelLength: FLOW_LIMITS.quickReplyLabelLength,
  outputs: 32,
  outputNameLength: 40,
  outputStringLength: 1_000,
  handoffReasonLength: 100,
  handoffSummaryLength: 2_000,
  sources: 10,
  /** a reply bigger than this is refused before parsing (the host enforces it on the body) */
  replyBytes: 64 * 1024,
});

export type ParticipantReplyError =
  | 'NOT_AN_OBJECT'
  | 'SESSION_MISMATCH'
  | 'TURN_MISMATCH'
  | 'STATUS_INVALID'
  | 'MESSAGES_INVALID'
  | 'OUTPUTS_INVALID'
  | 'HANDOFF_INVALID'
  | 'EMPTY_CONTINUE';

export type ParseReplyResult =
  | { readonly ok: true; readonly reply: ParticipantReplyV1 }
  | { readonly ok: false; readonly error: ParticipantReplyError; readonly detail: string };

const OUTPUT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const STATUSES: readonly ParticipantStatus[] = ['continue', 'resolved', 'handoff', 'failed'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(error: ParticipantReplyError, detail: string): ParseReplyResult {
  return { ok: false, error, detail };
}

/** control characters other than tab and line breaks; Postgres refuses U+0000 in text and jsonb */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Whether a string from outside may be stored as it is. */
export function isStorableText(value: string): boolean {
  return !CONTROL.test(value);
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !isStorableText(value)) return undefined;
  const text = value.normalize('NFC').trim();
  return text && [...text].length <= max ? text : undefined;
}

function parseMessage(raw: unknown): ParticipantMessage | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.type === 'text') {
    const text = cleanText(raw.text, PARTICIPANT_LIMITS.textLength);
    return text ? { type: 'text', text } : undefined;
  }
  if (raw.type === 'quickReplies') {
    const options = raw.options;
    if (
      !Array.isArray(options) ||
      options.length < 1 ||
      options.length > PARTICIPANT_LIMITS.quickReplyOptions
    )
      return undefined;
    const labels = options.map((option) =>
      cleanText(option, PARTICIPANT_LIMITS.quickReplyLabelLength),
    );
    if (labels.some((label) => label === undefined)) return undefined;
    // the choices go with a question: LINE and the widget do not send buttons without text
    const text = cleanText(raw.text, PARTICIPANT_LIMITS.textLength);
    return text ? { type: 'quickReplies', text, options: labels as string[] } : undefined;
  }
  return undefined;
}

/**
 * Checks a participant's answer to turn `expected.turn` of session `expected.sessionId`.
 * The input is untrusted JSON from outside: everything is checked and copied, nothing is passed on.
 */
export function parseParticipantReply(
  raw: unknown,
  expected: { readonly sessionId: string; readonly turn: number },
): ParseReplyResult {
  if (!isRecord(raw)) return fail('NOT_AN_OBJECT', 'reply must be a JSON object');
  if (raw.sessionId !== expected.sessionId)
    return fail('SESSION_MISMATCH', 'sessionId does not match the request');
  if (raw.turn !== expected.turn) return fail('TURN_MISMATCH', 'turn does not match the request');
  if (!STATUSES.includes(raw.status as ParticipantStatus))
    return fail('STATUS_INVALID', 'status must be continue, resolved, handoff or failed');
  const status = raw.status as ParticipantStatus;

  const rawMessages = raw.messages ?? [];
  if (!Array.isArray(rawMessages) || rawMessages.length > PARTICIPANT_LIMITS.messagesPerTurn)
    return fail(
      'MESSAGES_INVALID',
      `messages must be an array of at most ${PARTICIPANT_LIMITS.messagesPerTurn}`,
    );
  const messages: ParticipantMessage[] = [];
  for (const [index, item] of rawMessages.entries()) {
    const message = parseMessage(item);
    if (!message) return fail('MESSAGES_INVALID', `messages[${index}] is invalid`);
    messages.push(message);
  }
  if (status === 'continue' && messages.length === 0)
    return fail('EMPTY_CONTINUE', 'a reply that continues must say something to the customer');

  let outputs: Record<string, FlowScalar> | undefined;
  if (raw.outputs !== undefined) {
    if (!isRecord(raw.outputs) || Object.keys(raw.outputs).length > PARTICIPANT_LIMITS.outputs)
      return fail(
        'OUTPUTS_INVALID',
        `outputs must be an object of at most ${PARTICIPANT_LIMITS.outputs}`,
      );
    outputs = {};
    for (const [name, value] of Object.entries(raw.outputs)) {
      if (!OUTPUT_NAME.test(name)) return fail('OUTPUTS_INVALID', `output name ${name} is invalid`);
      const valid =
        value === null ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' &&
          value.length <= PARTICIPANT_LIMITS.outputStringLength &&
          isStorableText(value));
      if (!valid) return fail('OUTPUTS_INVALID', `output ${name} must be a short scalar`);
      outputs[name] = value as FlowScalar;
    }
  }

  let handoff: { reason?: string; summary?: string } | undefined;
  if (raw.handoff !== undefined) {
    if (!isRecord(raw.handoff)) return fail('HANDOFF_INVALID', 'handoff must be an object');
    const reason =
      raw.handoff.reason === undefined
        ? undefined
        : cleanText(raw.handoff.reason, PARTICIPANT_LIMITS.handoffReasonLength);
    const summary =
      raw.handoff.summary === undefined
        ? undefined
        : cleanText(raw.handoff.summary, PARTICIPANT_LIMITS.handoffSummaryLength);
    if (
      (raw.handoff.reason !== undefined && reason === undefined) ||
      (raw.handoff.summary !== undefined && summary === undefined)
    )
      return fail('HANDOFF_INVALID', 'handoff reason or summary is invalid');
    handoff = { ...(reason ? { reason } : {}), ...(summary ? { summary } : {}) };
  }

  // reports only: anything odd here is dropped rather than refusing the answer
  const sources = Array.isArray(raw.sources)
    ? raw.sources
        .slice(0, PARTICIPANT_LIMITS.sources)
        .filter(isRecord)
        .map((source) => ({
          // reports only: unusable text is dropped, not refused
          ...(typeof source.articleId === 'string' && isStorableText(source.articleId)
            ? { articleId: source.articleId.slice(0, 100) }
            : {}),
          ...(typeof source.title === 'string' && isStorableText(source.title)
            ? { title: source.title.slice(0, 200) }
            : {}),
        }))
    : undefined;
  const confidence =
    typeof raw.confidence === 'number' && raw.confidence >= 0 && raw.confidence <= 1
      ? raw.confidence
      : undefined;

  return {
    ok: true,
    reply: {
      sessionId: expected.sessionId,
      turn: expected.turn,
      status,
      messages,
      ...(outputs ? { outputs } : {}),
      ...(handoff ? { handoff } : {}),
      ...(sources?.length ? { sources } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    },
  };
}
