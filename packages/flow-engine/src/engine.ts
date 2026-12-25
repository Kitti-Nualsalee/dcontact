/**
 * Flow interpreter (ADR-042 §1, §2, §5).
 *
 * `startRun` and `step` are pure: they never touch a database, the network or the clock.
 * The host loads and locks the `flow_runs` row in the tenant transaction, calls `step` with the
 * event, stores the returned run and performs the returned effects through its channel port.
 *
 * Idempotency: every wait carries a token; a timer or effect result whose token does not match
 * the current wait is ignored, and a customer input whose id equals the last accepted input is
 * ignored. Effects that leave the process should be keyed by the run id and `run.seq`.
 */
import type { ExpressionDocument } from '@d-contact/cxa-contracts';
import { DcExprEvaluator } from '@d-contact/expression';
import { isWithinBusinessHours, type BusinessHoursSchedule } from './business-hours.js';
import type { CompiledFlowNode, CompiledFlowV1, LinkedSubflow } from './compile.js';
import {
  FLOW_LIMITS,
  SURVEY_SCALE_MAX,
  SURVEY_SCORE_PORT,
  dataTableKey,
  type DataTableColumn,
  type DtmfKey,
  type FlowLanguage,
  type FlowScalar,
  type FlowStepNode,
  type LocalizedText,
  type QueueComparison,
  type QueueMetric,
  type SurveyConfig,
  type ValueSource,
  type VoiceCollectConfig,
  type VoiceQueueWaiting,
} from './document.js';
import {
  isStorableText,
  type ParticipantEndReason,
  type ParticipantReplyV1,
} from './participant.js';
import {
  interpolate,
  interpolatePath,
  localize,
  localizeAudio,
  normalizeAnswer,
  utf8Length,
} from './text.js';

export const FLOW_RUN_SCHEMA = 1 as const;
export const MASKED = '[MASKED]';

export type FlowRunStatus = 'RUNNING' | 'WAITING' | 'SUSPENDED' | 'HANDED_OFF' | 'ENDED' | 'FAILED';

export type FlowWait =
  | {
      readonly kind: 'INPUT';
      readonly nodeId: string;
      readonly token: string;
      /** 1-based attempt number of the current prompt */
      readonly attempt: number;
      readonly expiresAt: string;
      /** VOICE: the prompt is still playing; `expiresAt` is then only a guard for a lost result */
      readonly prompting?: boolean;
      /** VOICE: keys of a number pressed so far */
      readonly digits?: string;
    }
  | {
      /** VOICE: a prompt plays and the flow continues when it ends */
      readonly kind: 'PLAYBACK';
      readonly nodeId: string;
      readonly token: string;
      readonly expiresAt: string;
    }
  | { readonly kind: 'ENQUEUE'; readonly nodeId: string; readonly token: string }
  /**
   * #1372 6c VOICE: the caller is leaving a message; the host answers `voicemail.result` once it is kept or lost.
   * `expiresAt` only guards a lost result (prompt, recording and a margin)
   */
  | {
      readonly kind: 'VOICEMAIL';
      readonly nodeId: string;
      readonly token: string;
      readonly expiresAt: string;
    }
  /** #1372 6c VOICE: the host books the callback asked for and answers `callback.result` */
  | { readonly kind: 'CALLBACK'; readonly nodeId: string; readonly token: string }
  /**
   * #1372 6d VOICE: the host calls an outside number and answers `transfer.result`. `expiresAt` only guards a lost
   * result (prompt, ringing and a margin)
   */
  | {
      readonly kind: 'TRANSFER';
      readonly nodeId: string;
      readonly token: string;
      readonly expiresAt: string;
    }
  | {
      /**
       * #1372 6b the work waits in a queue and the flow stays SUSPENDED: the queue step's `overflow` exit takes it
       * back when nobody answered in time. The host sends `queue.overflow` or, once an Agent took it, `queue.taken`
       */
      readonly kind: 'QUEUED';
      readonly nodeId: string;
      readonly token: string;
      readonly queueId: string;
    }
  | {
      /** BOT: a participant holds the conversation (ADR-042 §10) */
      readonly kind: 'PARTICIPANT';
      readonly nodeId: string;
      readonly token: string;
      /** with the run, names the session for the host */
      readonly sessionKey: string;
      /** number of the last request sent */
      readonly turn: number;
      /** whose answer the flow waits for */
      readonly phase: 'PARTICIPANT' | 'CUSTOMER';
      /** the sooner of this turn's limit and the session's */
      readonly expiresAt: string;
      readonly sessionExpiresAt: string;
      /** what the customer typed while the participant was still answering */
      readonly pending?: readonly string[];
    }
  | {
      /** API: an outside call is in flight; `expiresAt` only guards a lost result */
      readonly kind: 'CALL';
      readonly nodeId: string;
      readonly token: string;
      readonly expiresAt: string;
    };

export type FlowOutcome =
  | { readonly kind: 'QUEUED'; readonly nodeId: string; readonly queueId: string }
  /** the flow finished the work itself; reports count it as resolved by automation */
  | { readonly kind: 'ENDED'; readonly nodeId: string }
  /** #1372 6d the caller was joined to an outside number; the call is no longer the flow's nor a queue's */
  | { readonly kind: 'TRANSFERRED'; readonly nodeId: string; readonly number: string }
  | { readonly kind: 'ABANDONED'; readonly nodeId: string | null }
  /** the host must hand the work to the entry point's own queue */
  | { readonly kind: 'FAILED'; readonly nodeId: string | null; readonly reason: FlowFailureReason };

export type FlowFailureReason =
  | 'NODE_MISSING'
  | 'STEP_LIMIT'
  | 'VARIABLES_TOO_LARGE'
  | 'EXPRESSION_FAILED'
  | 'BUSINESS_HOURS_UNAVAILABLE'
  | 'QUEUE_STATUS_UNAVAILABLE'
  | 'QUEUE_UNRESOLVED'
  /** #1372 IDENTIFY ran without the host loading the customer */
  | 'CUSTOMER_UNAVAILABLE'
  | 'TEXT_EMPTY'
  | 'AUDIO_EMPTY'
  | 'PLAYBACK_FAILED'
  /** #1372 6e a SUBFLOW node without its subflow linked, or a run whose subflow version is gone */
  | 'SUBFLOW_UNAVAILABLE'
  /** #1372 6f a LOOKUP ran without the host loading its table, or the table is gone */
  | 'DATA_TABLE_UNAVAILABLE';

/** what a participant handing the work over said about it; shown to the agent who takes it */
export interface FlowHandoff {
  readonly reason?: string;
  readonly summary?: string;
}

export interface FlowTraceEntry {
  readonly at: string;
  readonly nodeId: string;
  readonly type: CompiledFlowNode['type'] | 'EVENT';
  /** port taken out of the node */
  readonly port?: string;
  readonly note?: string;
  /** customer answer or assigned value; `[MASKED]` when sensitive */
  readonly value?: FlowScalar;
  /** #1372 6e the subflow (lowercase flow id) the node belongs to; absent for the flow itself */
  readonly flowId?: string;
}

/** #1372 6e a SUBFLOW node the run is inside of, with the variables of the flow that called it */
export interface FlowFrame {
  readonly nodeId: string;
  /** lowercase id of the subflow running */
  readonly flowId: string;
  readonly vars: Readonly<Record<string, FlowScalar>>;
}

export interface FlowRunState {
  readonly schema: typeof FLOW_RUN_SCHEMA;
  readonly status: FlowRunStatus;
  readonly nodeId: string | null;
  readonly wait: FlowWait | null;
  /** incremented on every accepted event */
  readonly seq: number;
  readonly steps: number;
  readonly fallbackUsed: boolean;
  readonly language: FlowLanguage;
  readonly system: Readonly<Record<string, FlowScalar>>;
  readonly vars: Readonly<Record<string, FlowScalar>>;
  readonly lastInputId: string | null;
  readonly outcome: FlowOutcome | null;
  readonly trace: readonly FlowTraceEntry[];
  readonly traceDropped: number;
  /** BOT: the last hand-over summary; absent in runs stored before round 4 */
  readonly handoff?: FlowHandoff | null;
  /** #1372 6e the subflows the run is inside of, outermost first; `vars` are those of the innermost */
  readonly frames?: readonly FlowFrame[];
  /** #1372 6e lowercase subflow id → the version this run runs, kept from its start */
  readonly pins?: Readonly<Record<string, string>>;
}

export interface QueueStatusSnapshot {
  readonly availableAgents: number;
  readonly waiting: number;
  readonly oldestWaitSec: number;
}

/** #1372 the customer an IDENTIFY step found; only what a flow may copy into variables */
export interface FlowCustomer {
  readonly name: string | null;
  readonly company: string | null;
  readonly vip: boolean;
}

/** #1372 6f a data table as the host loads it: its columns, and each row by its key (`dataTableKey`) */
export interface FlowDataTable {
  readonly columns: readonly DataTableColumn[];
  /** values in the order of `columns`; null where the row has none */
  readonly rows: Readonly<Record<string, readonly FlowScalar[]>>;
}

/** #1372 6f a stored table ([key, value...] rows) as the engine reads it: each row by the key a LOOKUP compares */
export function dataTableOf(table: {
  columns: readonly DataTableColumn[];
  rows: readonly (readonly FlowScalar[])[];
}): FlowDataTable {
  return {
    columns: table.columns,
    rows: Object.fromEntries(table.rows.map(([key, ...values]) => [dataTableKey(key), values])),
  };
}

/** Values the host loads before calling the engine; the engine never fetches anything. */
export interface FlowEnvironment {
  readonly now: Date;
  /** keyed by lowercase id; must cover `compiled.references.businessHoursIds` */
  readonly businessHours?: Readonly<Record<string, BusinessHoursSchedule>>;
  /** keyed by lowercase queue id, only for queues used by QUEUE_STATUS conditions */
  readonly queueStatus?: Readonly<Record<string, QueueStatusSnapshot>>;
  /** VOICE: length in seconds of the prompt files, keyed by lowercase id; bounds a lost playback result */
  readonly promptDurationSec?: Readonly<Record<string, number>>;
  /** #1372 when `compiled.references.identifiesCustomer`: the customer of the work, null when none is known */
  readonly customer?: FlowCustomer | null;
  /** #1372 6f keyed by lowercase id: the tables of `compiled.references.dataTableIds`; a table that is gone is left out */
  readonly dataTables?: Readonly<Record<string, FlowDataTable>>;
  /**
   * #1372 6g when `compiled.references.asksSurvey`: when this customer was last asked a survey (ISO), null when
   * never or when the customer cannot be told apart (a hidden number); left out, nobody is held back
   */
  readonly surveyAskedAt?: string | null;
  /** #1372 6g 0-99, drawn by the host: a SURVEY asks when it is below the step's `samplePercent` (0 when left out) */
  readonly surveyRoll?: number;
  /** #1372 6g the host cannot tell customers apart safely (no key secret): a SURVEY asks nobody */
  readonly surveyUnavailable?: boolean;
}

export type FlowEvent =
  | {
      readonly type: 'input';
      /** message id from the host, used to drop replays */
      readonly inputId: string;
      readonly text: string;
      /** set when the customer tapped a quick reply that carries its option id */
      readonly optionId?: string;
    }
  | { readonly type: 'timer'; readonly token: string }
  /** VOICE: the caller pressed a key */
  | { readonly type: 'digit'; readonly inputId: string; readonly digit: DtmfKey }
  /** VOICE: the prompt of `token` ended (`ok`) or could not be played */
  | { readonly type: 'playback.result'; readonly token: string; readonly ok: boolean }
  | {
      readonly type: 'enqueue.result';
      readonly token: string;
      readonly ok: boolean;
      /** queue that accepted the work (may be the fallback queue) */
      readonly queueId?: string;
    }
  | { readonly type: 'abandon' }
  /** #1372 6c the message of `token` was kept for the team (`ok`), or not; `reason` is kept in the trace */
  | {
      readonly type: 'voicemail.result';
      readonly token: string;
      readonly ok: boolean;
      readonly reason?: string;
    }
  /** #1372 6d the outside number of `token` answered and the caller is with it (`ok`), or not */
  | {
      readonly type: 'transfer.result';
      readonly token: string;
      readonly ok: boolean;
      readonly reason?: string;
    }
  /** #1372 6c the callback of `token` was booked (`ok`), or could not be; `reason` is kept in the trace */
  | {
      readonly type: 'callback.result';
      readonly token: string;
      readonly ok: boolean;
      readonly reason?: string;
    }
  /** #1372 6b the wait of the queue step of `token` ran out: the flow goes on by its `overflow` exit */
  | { readonly type: 'queue.overflow'; readonly token: string }
  /** #1372 6b an Agent took the work the flow left waiting: the run is over */
  | { readonly type: 'queue.taken'; readonly token: string }
  /** BOT: the participant's checked answer to the request of `token` */
  | {
      readonly type: 'participant.reply';
      readonly token: string;
      readonly reply: ParticipantReplyV1;
    }
  /**
   * BOT: the request of `token` failed: a refused answer, an error status, a customer Contact
   * Governance restricts (`RESTRICTED`, before a session starts), or (`TIMEOUT`) no answer before
   * the endpoint's time ran out, which leaves by `timeout` like a late turn
   */
  | {
      readonly type: 'participant.error';
      readonly token: string;
      readonly error: 'UNAVAILABLE' | 'INVALID_REPLY' | 'REFUSED' | 'RESTRICTED' | 'TIMEOUT';
    }
  /**
   * API: the call of `token` ended; `body` is the parsed JSON answer when there was one. `RESTRICTED`:
   * not sent, because Contact Governance restricts the customer
   */
  | {
      readonly type: 'http.result';
      readonly token: string;
      readonly ok: boolean;
      readonly status?: number;
      readonly body?: unknown;
      readonly error?: 'RESTRICTED';
    };

export interface QuickReply {
  readonly optionId: string;
  readonly label: string;
}

export interface FlowAttachedData {
  /** shown to the agent and to visual apps */
  readonly variables: readonly { key: string; label: string; value: FlowScalar }[];
  /** reporting dimensions */
  readonly reportable: Readonly<Record<string, FlowScalar>>;
  /** BOT: what the participant said when it handed the work over */
  readonly handoff?: FlowHandoff;
}

export type FlowEffect =
  /** #1372 6g keep a survey question asked of the customer: the score, or null when not answered */
  | {
      readonly type: 'survey';
      readonly nodeId: string;
      readonly kind: 'CSAT';
      readonly score: number | null;
      readonly scale: typeof SURVEY_SCALE_MAX;
      /** the subflow the step is in, when it is not in the run's own flow */
      readonly subflow?: { readonly flowId: string; readonly versionId: string };
    }
  | {
      readonly type: 'message';
      readonly text: string;
      readonly quickReplies?: readonly QuickReply[];
      /** set when an automation participant wrote it (`SenderType.BOT`); else the flow did */
      readonly sender?: 'BOT';
    }
  /**
   * BOT: send one request of `dc.participant.v1` and report `participant.reply` or
   * `participant.error` with `token`. `end` needs no answer and has no token.
   */
  | {
      readonly type: 'participant.send';
      readonly token: string | null;
      readonly nodeId: string;
      readonly participantId: string;
      readonly sessionKey: string;
      readonly turn: number;
      readonly event: 'start' | 'message' | 'end';
      readonly inputs?: Readonly<Record<string, FlowScalar>>;
      readonly text?: string;
      readonly reason?: ParticipantEndReason;
      readonly deadlineMs: number;
    }
  /** API: call the registered endpoint and report `http.result` with `token` */
  | {
      readonly type: 'http.call';
      readonly token: string;
      readonly nodeId: string;
      readonly connectionId: string;
      readonly method: 'GET' | 'POST';
      readonly path: string;
      readonly body?: Readonly<Record<string, FlowScalar>>;
      readonly timeoutMs: number;
      readonly retries: number;
    }
  /**
   * #1372 6c VOICE: play `clips` (may be empty), a tone, then record the caller for up to `maxSec` seconds and give the
   * message to the team of the queue; answer `voicemail.result`
   */
  | {
      readonly type: 'voicemail';
      readonly token: string;
      readonly clips: readonly string[];
      readonly maxSec: number;
      readonly queueId: string;
    }
  /** #1372 6c VOICE: book a callback on the caller's number for the team of the queue; answer `callback.result` */
  | { readonly type: 'callback'; readonly token: string; readonly queueId: string }
  /**
   * #1372 6d VOICE: play `clips` (may be empty), then call `number` for up to `ringSec` seconds and join the caller to
   * it when it answers; answer `transfer.result`
   */
  | {
      readonly type: 'transfer';
      readonly token: string;
      readonly clips: readonly string[];
      readonly number: string;
      readonly ringSec: number;
    }
  /** VOICE: play the files in order and report `playback.result` with this token */
  | { readonly type: 'play'; readonly token: string; readonly clips: readonly string[] }
  /** VOICE: stop the prompt of `token`; its result is not needed */
  | { readonly type: 'playback.stop'; readonly token: string }
  | {
      readonly type: 'enqueue';
      readonly token: string;
      readonly queueId: string;
      readonly fallbackQueueId?: string;
      readonly priority?: number;
      /** VOICE: the files are already chosen for the caller's language */
      readonly waiting?: {
        readonly maxWaitSec: number;
        readonly clips: readonly string[];
        readonly timeoutClips: readonly string[];
      };
      readonly attached: FlowAttachedData;
    }
  | { readonly type: 'close'; readonly reason: 'FLOW_ENDED' };

export interface FlowStepResult {
  readonly run: FlowRunState;
  readonly effects: readonly FlowEffect[];
  /** true when the event did not apply to the current state and nothing changed */
  readonly ignored: boolean;
}

export interface StartRunInput {
  readonly language: FlowLanguage;
  readonly system: Readonly<Record<string, FlowScalar>>;
}

type CollectConfig = Extract<FlowStepNode, { type: 'COLLECT' }>['config'];
type SubflowConfig = Extract<FlowStepNode, { type: 'SUBFLOW' }>['config'];
type BotConfig = Extract<FlowStepNode, { type: 'BOT' }>['config'];
type ApiConfig = Extract<FlowStepNode, { type: 'API' }>['config'];

/** API: the longest a call may take with its retries, plus room for the host to report it */
const CALL_MARGIN_SEC = 15;
/** API: a string read from an answer longer than this is not taken */
const RESULT_STRING_MAX = 1_000;

function isVoiceCollect(config: CollectConfig): config is VoiceCollectConfig {
  return config.mode === 'MENU' || config.mode === 'DIGITS';
}

const surveyQuestions = new WeakMap<SurveyConfig, CollectConfig>();
/** #1372 6g a SURVEY asks as a menu of its own: buttons 1-5 in a chat, keys 1-5 on a call */
function surveyQuestion(config: SurveyConfig): CollectConfig {
  const known = surveyQuestions.get(config);
  if (known) return known;
  const scores = Array.from({ length: SURVEY_SCALE_MAX }, (_, at) => String(at + 1));
  const base = { timeoutSec: config.timeoutSec, maxAttempts: config.maxAttempts };
  const question: CollectConfig = config.audio
    ? {
        ...base,
        mode: 'MENU',
        audio: config.audio,
        ...(config.retryAudio ? { retryAudio: config.retryAudio } : {}),
        options: scores.map((score) => ({ portId: `score${score}`, key: score as DtmfKey })),
      }
    : {
        ...base,
        mode: 'QUICK_REPLY',
        prompt: config.prompt ?? {},
        ...(config.retryPrompt ? { retryPrompt: config.retryPrompt } : {}),
        options: scores.map((score) => ({
          portId: `score${score}`,
          label: { th: score, en: score },
        })),
      };
  surveyQuestions.set(config, question);
  return question;
}

/** The question a node asks: a COLLECT's own, or the one a SURVEY asks */
function questionOf(node: CompiledFlowNode | undefined): CollectConfig | undefined {
  if (node?.type === 'COLLECT') return node.config as CollectConfig;
  if (node?.type === 'SURVEY') return surveyQuestion(node.config as SurveyConfig);
  return undefined;
}

const TERMINAL: ReadonlySet<FlowRunStatus> = new Set(['HANDED_OFF', 'ENDED', 'FAILED']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const evaluator = new DcExprEvaluator();

class NodeFailure extends Error {
  constructor(
    readonly reason: FlowFailureReason,
    readonly terminal = false,
  ) {
    super(reason);
  }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Working copy used during one engine call. */
class Execution {
  readonly run: Mutable<FlowRunState>;
  readonly effects: FlowEffect[] = [];
  private callSteps = 0;
  /** #1372 6e the flow whose nodes run now: the linked flow, or the subflow the run is inside of */
  compiled: CompiledFlowV1;

  constructor(
    readonly root: CompiledFlowV1,
    run: FlowRunState,
    public env: FlowEnvironment,
  ) {
    this.run = {
      ...run,
      system: { ...run.system },
      vars: { ...run.vars },
      trace: [...run.trace],
    };
    // step() refuses a run whose subflow is not linked before getting here
    this.compiled = activeFlow(root, run) ?? root;
  }

  private get at(): string {
    return this.env.now.toISOString();
  }

  token(): string {
    return `w${this.run.seq}.${this.run.steps}`;
  }

  trace(entry: Omit<FlowTraceEntry, 'at' | 'flowId'>): void {
    const trace = this.run.trace as FlowTraceEntry[];
    const frame = this.run.frames?.at(-1);
    trace.push({ at: this.at, ...entry, ...(frame ? { flowId: frame.flowId } : {}) });
    if (trace.length > FLOW_LIMITS.traceEntries) {
      trace.splice(0, trace.length - FLOW_LIMITS.traceEntries);
      this.run.traceDropped += 1;
    }
  }

  isSensitive(key: string | undefined): boolean {
    return key !== undefined && this.compiled.variables[key]?.sensitive === true;
  }

  render(text: LocalizedText | undefined): string {
    return interpolate(localize(text, this.run.language), {
      vars: this.run.vars,
      system: this.run.system,
    }).trim();
  }

  assign(key: string, value: FlowScalar): void {
    (this.run.vars as Record<string, FlowScalar>)[key] = value;
    if (utf8Length(JSON.stringify(this.run.vars)) > FLOW_LIMITS.variablesBytes)
      throw new NodeFailure('VARIABLES_TOO_LARGE');
  }

  resolve<T extends FlowScalar>(source: ValueSource<T>): FlowScalar {
    return 'value' in source ? source.value : (this.run.vars[source.var] ?? null);
  }

  quickReplies(node: CompiledFlowNode): QuickReply[] | undefined {
    const config = questionOf(node);
    if (config?.mode !== 'QUICK_REPLY') return undefined;
    return config.options.map((option) => ({
      optionId: option.portId,
      label: localize(option.label, this.run.language),
    }));
  }

  /** Sends the prompt of a COLLECT node and waits for the answer. */
  prompt(node: CompiledFlowNode, attempt: number): void {
    const config = questionOf(node);
    if (!config) throw new NodeFailure('NODE_MISSING');
    if (isVoiceCollect(config)) return this.voicePrompt(node, config, attempt);
    const text = this.render(
      attempt > 1 && config.retryPrompt ? config.retryPrompt : config.prompt,
    );
    if (!text) throw new NodeFailure('TEXT_EMPTY');
    const quickReplies = this.quickReplies(node);
    this.effects.push({ type: 'message', text, ...(quickReplies ? { quickReplies } : {}) });
    this.run.status = 'WAITING';
    this.run.nodeId = node.nodeId;
    this.run.wait = {
      kind: 'INPUT',
      nodeId: node.nodeId,
      token: this.token(),
      attempt,
      expiresAt: new Date(this.env.now.getTime() + config.timeoutSec * 1000).toISOString(),
    };
  }

  /** Starts a prompt; returns its token and when its result counts as lost. */
  private play(clips: readonly string[]): { token: string; expiresAt: string } {
    if (!clips.length) throw new NodeFailure('AUDIO_EMPTY');
    // one event can start more than one prompt, so the place in the effects is part of the token
    const token = `${this.token()}.${this.effects.length}`;
    this.effects.push({ type: 'play', token, clips });
    const lengths = clips.map((id) => this.env.promptDurationSec?.[id.toLowerCase()]);
    const seconds = lengths.some((length) => length === undefined)
      ? FLOW_LIMITS.playbackGuardSec
      : lengths.reduce<number>((sum, length) => sum + length!, FLOW_LIMITS.playbackMarginSec);
    return { token, expiresAt: this.in(seconds) };
  }

  private in(seconds: number): string {
    return new Date(this.env.now.getTime() + seconds * 1000).toISOString();
  }

  /** Plays a prompt and continues after it. */
  private playAndWait(nodeId: string, clips: readonly string[]): void {
    const playback = this.play(clips);
    this.run.status = 'WAITING';
    this.run.nodeId = nodeId;
    this.run.wait = { kind: 'PLAYBACK', nodeId, ...playback };
  }

  private voicePrompt(node: CompiledFlowNode, config: VoiceCollectConfig, attempt: number): void {
    const language = this.run.language;
    const retry = attempt > 1 ? localizeAudio(config.retryAudio, language) : [];
    const playback = this.play(retry.length ? retry : localizeAudio(config.audio, language));
    this.run.status = 'WAITING';
    this.run.nodeId = node.nodeId;
    this.run.wait = {
      kind: 'INPUT',
      nodeId: node.nodeId,
      attempt,
      prompting: true,
      ...playback,
    };
  }

  /** Asks again, or leaves through `port` when the attempts are used up. */
  private retryOr(
    node: CompiledFlowNode,
    config: VoiceCollectConfig,
    attempt: number,
    port: 'noMatch' | 'timeout',
  ): void {
    this.continueFrom(node.nodeId, () => {
      if (attempt >= config.maxAttempts) return this.take(node, port);
      this.trace({ nodeId: node.nodeId, type: node.type, note: `retry:${port}` });
      this.prompt(node, attempt + 1);
      return undefined;
    });
  }

  private voiceNode(nodeId: string): { node: CompiledFlowNode; config: VoiceCollectConfig } {
    const node = this.compiled.nodes[nodeId];
    const config = questionOf(node);
    if (!node || !config || !isVoiceCollect(config)) throw new NodeFailure('NODE_MISSING');
    return { node, config };
  }

  /** The number is complete: by its length, its end key, or a pause after the last key. */
  private finishDigits(
    node: CompiledFlowNode,
    config: Extract<VoiceCollectConfig, { mode: 'DIGITS' }>,
    attempt: number,
    digits: string,
  ): void {
    if (digits.length < config.minDigits) return this.retryOr(node, config, attempt, 'noMatch');
    const masked = config.mask === true || this.isSensitive(config.assign);
    this.continueFrom(node.nodeId, () => {
      this.assign(config.assign, digits);
      return this.take(node, 'done', masked ? MASKED : digits);
    });
  }

  /** Returns false when the key is not taken in the current state. */
  digit(key: DtmfKey): boolean {
    const wait = this.run.wait;
    if (wait?.kind === 'PLAYBACK') {
      const node = this.compiled.nodes[wait.nodeId];
      const config = node?.config as { interruptible?: boolean } | undefined;
      if (node?.type !== 'PLAY' || config?.interruptible !== true) return false;
      this.effects.push({ type: 'playback.stop', token: wait.token });
      this.continueFrom(wait.nodeId, () => this.take(node, 'next'));
      // the caller already knows the menu: the key answers it, and its prompt is not played
      const next = this.run.wait;
      // a survey's question is always heard: a key that skipped the message before it is not a score
      if (
        next?.kind === 'INPUT' &&
        this.compiled.nodes[next.nodeId]?.type !== 'SURVEY' &&
        this.digit(key)
      ) {
        const skipped = (effect: FlowEffect) =>
          (effect.type === 'play' || effect.type === 'playback.stop') &&
          effect.token === next.token;
        this.effects.splice(0, this.effects.length, ...this.effects.filter((e) => !skipped(e)));
      }
      return true;
    }
    if (wait?.kind !== 'INPUT') return false;
    const { node, config } = this.voiceNode(wait.nodeId);
    if (wait.prompting) {
      if (config.interruptible === false) return false;
      this.effects.push({ type: 'playback.stop', token: wait.token });
    }
    if (config.mode === 'MENU') {
      const option = config.options.find((candidate) => candidate.key === key);
      if (!option) {
        this.retryOr(node, config, wait.attempt, 'noMatch');
        return true;
      }
      this.continueFrom(node.nodeId, () => {
        if (option.language) {
          this.run.language = option.language;
          (this.run.system as Record<string, FlowScalar>).language = option.language;
        }
        if (config.assign) this.assign(config.assign, option.portId);
        return this.take(node, option.portId, option.portId);
      });
      return true;
    }
    const digits = wait.digits ?? '';
    if (key === config.terminator) this.finishDigits(node, config, wait.attempt, digits);
    else if (key === '*' || key === '#') this.retryOr(node, config, wait.attempt, 'noMatch');
    else if (digits.length + 1 >= config.maxDigits)
      this.finishDigits(node, config, wait.attempt, digits + key);
    else
      this.run.wait = {
        ...wait,
        prompting: false,
        digits: digits + key,
        expiresAt: this.in(config.interDigitSec),
      };
    return true;
  }

  /** The prompt ended, could not be played, or its result was lost (treated as ended). */
  playbackEnded(ok: boolean): void {
    const wait = this.run.wait;
    if (wait?.kind === 'PLAYBACK') {
      const node = this.compiled.nodes[wait.nodeId];
      // the call ends here whether or not the goodbye was heard
      if (node?.type === 'END') return this.continueFrom(wait.nodeId, () => this.end(wait.nodeId));
      this.continueFrom(wait.nodeId, () => {
        if (!node) throw new NodeFailure('NODE_MISSING');
        if (!ok) throw new NodeFailure('PLAYBACK_FAILED');
        return this.take(node, 'next');
      });
      return;
    }
    if (wait?.kind !== 'INPUT') return;
    const { config } = this.voiceNode(wait.nodeId);
    if (!ok)
      this.continueFrom(wait.nodeId, () => {
        throw new NodeFailure('PLAYBACK_FAILED');
      });
    else this.run.wait = { ...wait, prompting: false, expiresAt: this.in(config.timeoutSec) };
  }

  /** The caller pressed nothing more within the time given. */
  voiceTimeout(): void {
    const wait = this.run.wait;
    if (wait?.kind === 'PLAYBACK' || (wait?.kind === 'INPUT' && wait.prompting))
      return this.playbackEnded(true);
    if (wait?.kind !== 'INPUT') return;
    const { node, config } = this.voiceNode(wait.nodeId);
    if (config.mode === 'DIGITS' && wait.digits)
      this.finishDigits(node, config, wait.attempt, wait.digits);
    else this.retryOr(node, config, wait.attempt, 'timeout');
  }

  /** Runs `work` for a waiting node; a failure there goes to the fallback like one inside the node. */
  guarded(nodeId: string, work: () => void): void {
    this.continueFrom(nodeId, () => {
      work();
      return undefined;
    });
  }

  // ---- BOT (ADR-042 §10) ----

  private botNode(nodeId: string): { node: CompiledFlowNode; config: BotConfig } {
    const node = this.compiled.nodes[nodeId];
    if (node?.type !== 'BOT') throw new NodeFailure('NODE_MISSING');
    return { node, config: node.config as BotConfig };
  }

  /** Values sent out by a BOT or API node; the compiler refused sensitive ones not allowed. */
  private exchangeValues(
    inputs: readonly { name: string; var: string }[] | undefined,
  ): Record<string, FlowScalar> {
    const values: Record<string, FlowScalar> = {};
    for (const input of inputs ?? []) values[input.name] = this.run.vars[input.var] ?? null;
    return values;
  }

  private sendTurn(
    node: CompiledFlowNode,
    config: BotConfig,
    wait: { sessionKey: string; sessionExpiresAt: string },
    turn: number,
    event: 'start' | 'message',
    text?: string,
  ): void {
    const token = `${this.token()}.b${turn}`;
    this.effects.push({
      type: 'participant.send',
      token,
      nodeId: node.nodeId,
      participantId: config.participantId,
      sessionKey: wait.sessionKey,
      turn,
      event,
      ...(event === 'start' ? { inputs: this.exchangeValues(config.inputs) } : {}),
      ...(text !== undefined ? { text } : {}),
      deadlineMs: config.turnTimeoutSec * 1000,
    });
    this.run.status = 'WAITING';
    this.run.nodeId = node.nodeId;
    this.run.wait = {
      kind: 'PARTICIPANT',
      nodeId: node.nodeId,
      token,
      sessionKey: wait.sessionKey,
      turn,
      phase: 'PARTICIPANT',
      // a voice bot talks to the caller on the line until it reports: only the session limit applies; the
      // host gives up on a bot that does not take the call (#1365)
      expiresAt: this.voice
        ? wait.sessionExpiresAt
        : this.sooner(config.turnTimeoutSec, wait.sessionExpiresAt),
      sessionExpiresAt: wait.sessionExpiresAt,
    };
  }

  /** A voice flow: its BOT hands the call to a voice bot (`VOICE_SIP`) instead of exchanging messages. */
  private get voice(): boolean {
    return this.compiled.family === 'VOICE';
  }

  private sooner(seconds: number, limit: string): string {
    const at = this.in(seconds);
    return at < limit ? at : limit;
  }

  private startSession(node: CompiledFlowNode): void {
    const config = node.config as BotConfig;
    this.trace({ nodeId: node.nodeId, type: node.type, note: 'session-start' });
    // a summary belongs to the session that wrote it
    this.run.handoff = null;
    const wait = {
      sessionKey: `${node.nodeId}.${this.run.seq}.${this.run.steps}`,
      sessionExpiresAt: this.in(config.sessionTimeoutSec),
    };
    this.sendTurn(node, config, wait, 1, 'start');
  }

  /** Tells the participant the flow stopped the session; no answer is awaited. */
  endSession(reason: ParticipantEndReason): void {
    const wait = this.run.wait;
    if (wait?.kind !== 'PARTICIPANT') return;
    const node = this.compiled.nodes[wait.nodeId];
    if (node?.type !== 'BOT') return;
    this.effects.push({
      type: 'participant.send',
      token: null,
      nodeId: wait.nodeId,
      participantId: (node.config as BotConfig).participantId,
      sessionKey: wait.sessionKey,
      turn: wait.turn + 1,
      event: 'end',
      reason,
      deadlineMs: (node.config as BotConfig).turnTimeoutSec * 1000,
    });
  }

  /** The flow takes the conversation back through `port` after ending the session itself. */
  private leaveSession(
    reason: ParticipantEndReason,
    port: 'timeout' | 'failed',
    note: string,
  ): void {
    const wait = this.run.wait as Extract<FlowWait, { kind: 'PARTICIPANT' }>;
    this.endSession(reason);
    const { node } = this.botNode(wait.nodeId);
    this.trace({ nodeId: node.nodeId, type: node.type, note });
    this.continueFrom(node.nodeId, () => this.take(node, port));
  }

  /** A customer message while a participant holds the conversation. */
  botInput(text: string): void {
    const wait = this.run.wait as Extract<FlowWait, { kind: 'PARTICIPANT' }>;
    if (wait.phase === 'PARTICIPANT') {
      const pending = [...(wait.pending ?? [])];
      if (pending.length < FLOW_LIMITS.botPendingInputs) pending.push(text);
      else this.trace({ nodeId: wait.nodeId, type: 'BOT', note: 'input-dropped' });
      this.run.wait = { ...wait, pending };
      return;
    }
    this.nextTurn(wait, text);
  }

  private nextTurn(wait: Extract<FlowWait, { kind: 'PARTICIPANT' }>, text: string): void {
    const { node, config } = this.botNode(wait.nodeId);
    if (wait.turn >= (config.maxTurns ?? 1))
      return this.leaveSession('MAX_TURNS', 'timeout', 'max-turns');
    this.sendTurn(node, config, wait, wait.turn + 1, 'message', text);
  }

  botReply(reply: ParticipantReplyV1): void {
    const wait = this.run.wait as Extract<FlowWait, { kind: 'PARTICIPANT' }>;
    const { node, config } = this.botNode(wait.nodeId);
    // a voice bot speaks on the line; `continue` only says it took the call, and its final report follows
    if (this.voice) {
      if (reply.messages.length)
        this.trace({ nodeId: node.nodeId, type: node.type, note: 'messages-ignored' });
      if (reply.status === 'continue') return;
    }
    for (const message of this.voice ? [] : reply.messages) {
      if (message.type === 'text') {
        this.effects.push({ type: 'message', text: message.text, sender: 'BOT' });
        continue;
      }
      this.effects.push({
        type: 'message',
        text: message.text ?? '',
        sender: 'BOT',
        quickReplies: message.options.map((label, index) => ({
          optionId: `bot${index + 1}`,
          label,
        })),
      });
    }
    if (reply.status === 'continue') {
      if (wait.pending?.length) {
        this.nextTurn({ ...wait, pending: [] }, wait.pending.join('\n'));
        return;
      }
      this.run.wait = {
        ...wait,
        token: `${this.token()}.c${wait.turn}`,
        phase: 'CUSTOMER',
        expiresAt: this.sooner(config.idleTimeoutSec ?? 0, wait.sessionExpiresAt),
        pending: [],
      };
      return;
    }
    this.continueFrom(node.nodeId, () => {
      for (const output of config.outputs ?? []) {
        const value = reply.outputs?.[output.name];
        if (value === undefined) continue;
        const declaration = this.compiled.variables[output.var];
        if (value !== null && typeof value !== declaration?.type) {
          this.trace({ nodeId: node.nodeId, type: node.type, note: `output-type:${output.name}` });
          continue;
        }
        this.assign(output.var, value);
      }
      if (reply.status === 'handoff' && (reply.handoff?.reason || reply.handoff?.summary))
        this.run.handoff = { ...reply.handoff };
      return this.take(node, reply.status);
    });
  }

  botError(error: string): void {
    // a participant that never answered is late, not broken: the same exit as a turn timeout
    if (error === 'TIMEOUT') return this.leaveSession('TIMEOUT', 'timeout', 'participant-timeout');
    const wait = this.run.wait as Extract<FlowWait, { kind: 'PARTICIPANT' }>;
    const { node } = this.botNode(wait.nodeId);
    this.trace({ nodeId: node.nodeId, type: node.type, note: `participant-error:${error}` });
    this.endSession('FLOW_STOPPED');
    this.continueFrom(node.nodeId, () => this.take(node, 'failed'));
  }

  botTimeout(): void {
    const wait = this.run.wait as Extract<FlowWait, { kind: 'PARTICIPANT' }>;
    const over = wait.expiresAt >= wait.sessionExpiresAt;
    const note = over
      ? 'session-timeout'
      : wait.phase === 'PARTICIPANT'
        ? 'participant-timeout'
        : 'customer-timeout';
    this.leaveSession('TIMEOUT', 'timeout', note);
  }

  // ---- API (plan §5.5) ----

  private call(node: CompiledFlowNode): string | undefined {
    const config = node.config as ApiConfig;
    const token = this.token();
    const path = config.path
      ? interpolatePath(config.path, { vars: this.run.vars, system: this.run.system })
      : '';
    if (path === null) {
      // a value would move the call out of the endpoint's path: it is not sent
      this.trace({ nodeId: node.nodeId, type: node.type, note: 'path-invalid' });
      return this.take(node, 'failed');
    }
    this.effects.push({
      type: 'http.call',
      token,
      nodeId: node.nodeId,
      connectionId: config.connectionId,
      method: config.method,
      path,
      ...(config.method === 'POST' ? { body: this.exchangeValues(config.body) } : {}),
      timeoutMs: config.timeoutMs,
      retries: config.retries,
    });
    this.run.status = 'WAITING';
    this.run.wait = {
      kind: 'CALL',
      nodeId: node.nodeId,
      token,
      expiresAt: this.in(
        Math.ceil((config.timeoutMs * (config.retries + 1)) / 1000) + CALL_MARGIN_SEC,
      ),
    };
    return undefined;
  }

  callResult(event: Extract<FlowEvent, { type: 'http.result' }> | null): void {
    const wait = this.run.wait as Extract<FlowWait, { kind: 'CALL' }>;
    const node = this.compiled.nodes[wait.nodeId];
    this.continueFrom(wait.nodeId, () => {
      if (node?.type !== 'API') throw new NodeFailure('NODE_MISSING');
      const status = event?.status;
      const success =
        event?.ok === true &&
        !event.error &&
        typeof status === 'number' &&
        status >= 200 &&
        status < 300;
      this.trace({
        nodeId: node.nodeId,
        type: node.type,
        note: !event ? 'call-lost' : event.error ? 'restricted' : `status:${status ?? 'none'}`,
      });
      if (!success) return this.take(node, 'failed');
      for (const mapping of (node.config as ApiConfig).results ?? [])
        this.assign(mapping.var, this.resultValue(event!.body, mapping.path, mapping.var));
      return this.take(node, 'success');
    });
  }

  /** A value read from an answer, kept only when it fits the variable; otherwise null. */
  private resultValue(body: unknown, path: string, key: string): FlowScalar {
    let current: unknown = body;
    for (const part of path.split('.')) {
      if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
      else if (current && typeof current === 'object' && !Array.isArray(current))
        current = Object.prototype.hasOwnProperty.call(current, part)
          ? (current as Record<string, unknown>)[part]
          : undefined;
      else current = undefined;
    }
    const type = this.compiled.variables[key]?.type;
    if (type === 'string' && (typeof current === 'number' || typeof current === 'boolean'))
      return String(current);
    if (type === 'string' && typeof current === 'string')
      return current.length <= RESULT_STRING_MAX && isStorableText(current) ? current : null;
    if (type === 'number' && typeof current === 'number' && Number.isFinite(current))
      return current;
    if (type === 'boolean' && typeof current === 'boolean') return current;
    return null;
  }

  /** The flow reached an END: the work is over, or a subflow returns to the flow that called it. */
  end(nodeId: string): string | undefined {
    if (this.run.frames?.length) return this.leaveSubflow(nodeId);
    this.effects.push({ type: 'close', reason: 'FLOW_ENDED' });
    this.trace({ nodeId, type: 'END' });
    this.finish('ENDED', { kind: 'ENDED', nodeId });
    return undefined;
  }

  /** #1372 6e starts the subflow of a SUBFLOW node with the inputs it names; nothing else of this flow crosses. */
  private enterSubflow(node: CompiledFlowNode): string {
    const config = node.config as SubflowConfig;
    const linked = this.compiled.subflows?.[node.nodeId];
    const frames = this.run.frames ?? [];
    if (!linked || frames.length >= FLOW_LIMITS.subflowDepth)
      throw new NodeFailure('SUBFLOW_UNAVAILABLE');
    const child = linked.compiled;
    const vars: Record<string, FlowScalar> = {};
    for (const declaration of Object.values(child.variables))
      vars[declaration.key] = declaration.defaultValue ?? null;
    for (const input of config.inputs ?? []) vars[input.key] = this.resolve(input.source);
    if (utf8Length(JSON.stringify(vars)) > FLOW_LIMITS.variablesBytes)
      throw new NodeFailure('VARIABLES_TOO_LARGE');
    this.trace({ nodeId: node.nodeId, type: node.type, note: 'enter' });
    this.run.frames = [
      ...frames,
      { nodeId: node.nodeId, flowId: linked.flowId, vars: this.run.vars },
    ];
    this.run.vars = vars;
    this.compiled = child;
    return child.entryNodeId;
  }

  /** #1372 6e back in the calling flow: its variables again, with the outputs the SUBFLOW node names. */
  private leaveSubflow(nodeId: string): string {
    this.trace({ nodeId, type: 'END', note: 'return' });
    const frames = [...this.run.frames!];
    const frame = frames.pop()!;
    const outputs = this.run.vars;
    this.run.frames = frames;
    this.run.vars = { ...frame.vars };
    this.compiled = activeFlow(this.root, this.run) ?? this.root;
    const caller = this.compiled.nodes[frame.nodeId];
    if (caller?.type !== 'SUBFLOW') throw new NodeFailure('NODE_MISSING');
    for (const output of (caller.config as SubflowConfig).outputs ?? [])
      this.assign(output.var, outputs[output.key] ?? null);
    return this.take(caller, 'done');
  }

  private queueWaiting(waiting: VoiceQueueWaiting) {
    return {
      maxWaitSec: waiting.maxWaitSec,
      clips: localizeAudio(waiting.audio, this.run.language),
      timeoutClips: localizeAudio(waiting.timeoutAudio, this.run.language),
    };
  }

  /** Runs nodes from `nodeId` until the flow waits or finishes. */
  advance(nodeId: string): void {
    let current: string | undefined = nodeId;
    this.run.status = 'RUNNING';
    this.run.wait = null;
    while (current !== undefined) {
      const executing: string = current;
      try {
        current = this.execute(executing);
      } catch (error) {
        if (!(error instanceof NodeFailure)) throw error;
        current = this.recover(executing, error);
      }
    }
  }

  recover(nodeId: string, failure: NodeFailure): string | undefined {
    this.trace({ nodeId, type: 'EVENT', note: `failed:${failure.reason}` });
    const fallback = this.compiled.fallbackNodeId;
    if (!failure.terminal && !this.run.fallbackUsed && nodeId !== fallback) {
      this.run.fallbackUsed = true;
      this.callSteps = 0;
      return fallback;
    }
    this.finish('FAILED', { kind: 'FAILED', nodeId, reason: failure.reason });
    return undefined;
  }

  /**
   * Runs `leave` (which picks the next node out of a waiting node) and continues from there;
   * a failure while leaving is handled like a failure inside the node.
   */
  continueFrom(nodeId: string, leave: () => string | undefined): void {
    let next: string | undefined;
    try {
      next = leave();
    } catch (error) {
      if (!(error instanceof NodeFailure)) throw error;
      next = this.recover(nodeId, error);
    }
    if (next !== undefined) this.advance(next);
  }

  finish(status: FlowRunStatus, outcome: FlowOutcome | null): void {
    this.run.status = status;
    this.run.wait = null;
    this.run.outcome = outcome;
  }

  /** Executes one node and returns the next node id, or undefined when the flow stops here. */
  private execute(nodeId: string): string | undefined {
    if (this.run.steps >= FLOW_LIMITS.stepsPerRun) throw new NodeFailure('STEP_LIMIT', true);
    if (this.callSteps >= FLOW_LIMITS.stepsPerCall) throw new NodeFailure('STEP_LIMIT');
    const node = this.compiled.nodes[nodeId];
    if (!node) throw new NodeFailure('NODE_MISSING');
    this.run.steps += 1;
    this.callSteps += 1;
    this.run.nodeId = nodeId;

    switch (node.type) {
      case 'TRIGGER':
        return this.take(node, 'next');
      case 'PLAY': {
        const config = node.config as Extract<FlowStepNode, { type: 'PLAY' }>['config'];
        if (config.audio) {
          this.playAndWait(nodeId, localizeAudio(config.audio, this.run.language));
          return undefined;
        }
        const text = this.render(config.text);
        if (!text) throw new NodeFailure('TEXT_EMPTY');
        this.effects.push({ type: 'message', text });
        return this.take(node, 'next');
      }
      case 'COLLECT':
        this.trace({ nodeId, type: node.type, note: 'prompt' });
        this.prompt(node, 1);
        return undefined;
      case 'SURVEY': {
        const config = node.config as SurveyConfig;
        // ADR-012 §5: a customer asked lately, or a run outside the sample, is not asked
        const askedAt = this.env.surveyAskedAt ? Date.parse(this.env.surveyAskedAt) : NaN;
        if (
          config.suppressDays > 0 &&
          Number.isFinite(askedAt) &&
          this.env.now.getTime() - askedAt < config.suppressDays * 86_400_000
        ) {
          this.trace({ nodeId, type: node.type, note: 'survey-suppressed' });
          return this.take(node, 'skipped');
        }
        if (this.env.surveyUnavailable) {
          this.trace({ nodeId, type: node.type, note: 'survey-unavailable' });
          return this.take(node, 'skipped');
        }
        if ((this.env.surveyRoll ?? 0) >= config.samplePercent) {
          this.trace({ nodeId, type: node.type, note: 'survey-not-sampled' });
          return this.take(node, 'skipped');
        }
        this.trace({ nodeId, type: node.type, note: 'prompt' });
        this.prompt(node, 1);
        return undefined;
      }
      case 'CONDITION':
        return this.take(node, this.condition(node));
      case 'SETVAR': {
        const config = node.config as Extract<FlowStepNode, { type: 'SETVAR' }>['config'];
        for (const assignment of config.assignments)
          this.assign(assignment.var, this.resolve(assignment.value));
        return this.take(node, 'next');
      }
      case 'BOT':
        this.startSession(node);
        return undefined;
      case 'API':
        return this.call(node);
      case 'IDENTIFY': {
        const customer = this.env.customer;
        if (customer === undefined) throw new NodeFailure('CUSTOMER_UNAVAILABLE');
        if (!customer) return this.take(node, 'notFound');
        const config = node.config as Extract<FlowStepNode, { type: 'IDENTIFY' }>['config'];
        // a field the customer has no value for leaves its variable as it was
        for (const { field, var: key } of config.assign ?? []) {
          const value = customer[field];
          if (value !== null) this.assign(key, value);
        }
        return this.take(node, 'found');
      }
      case 'LOOKUP': {
        const config = node.config as Extract<FlowStepNode, { type: 'LOOKUP' }>['config'];
        const table = this.env.dataTables?.[config.tableId.toLowerCase()];
        if (!table) throw new NodeFailure('DATA_TABLE_UNAVAILABLE');
        const key = dataTableKey(this.resolve(config.key));
        // own rows only: a key such as "constructor" is not a row
        const row = key && Object.hasOwn(table.rows, key) ? table.rows[key] : undefined;
        if (!row) return this.take(node, 'notFound');
        // a column the table no longer has, or a value the row does not have, leaves its variable as it was
        for (const { column, var: target } of config.assign ?? []) {
          const at = table.columns.findIndex((candidate) => candidate.key === column);
          const value = at < 0 ? null : (row[at] ?? null);
          // a column whose type was changed after the flow was published is not copied into the wrong type
          const declared = this.compiled.variables[target]?.type;
          if (value !== null && typeof value === declared) this.assign(target, value);
        }
        return this.take(node, 'found');
      }
      case 'QUEUE':
        return this.enqueue(node);
      case 'TRANSFER': {
        const config = node.config as Extract<FlowStepNode, { type: 'TRANSFER' }>['config'];
        const clips = localizeAudio(config.audio, this.run.language);
        const promptSec = clips.reduce(
          (sum, id) =>
            sum + (this.env.promptDurationSec?.[id.toLowerCase()] ?? FLOW_LIMITS.playbackGuardSec),
          0,
        );
        this.run.status = 'WAITING';
        this.run.nodeId = nodeId;
        this.run.wait = {
          kind: 'TRANSFER',
          nodeId,
          token: this.token(),
          expiresAt: this.in(promptSec + config.ringSec + FLOW_LIMITS.playbackMarginSec * 3),
        };
        this.effects.push({
          type: 'transfer',
          token: this.run.wait.token,
          clips,
          number: config.number,
          ringSec: config.ringSec,
        });
        return undefined;
      }
      case 'VOICEMAIL': {
        const config = node.config as Extract<FlowStepNode, { type: 'VOICEMAIL' }>['config'];
        const clips = localizeAudio(config.audio, this.run.language);
        const promptSec = clips.length
          ? clips.reduce(
              (sum, id) =>
                sum +
                (this.env.promptDurationSec?.[id.toLowerCase()] ?? FLOW_LIMITS.playbackGuardSec),
              0,
            )
          : 0;
        this.run.status = 'WAITING';
        this.run.nodeId = nodeId;
        this.run.wait = {
          kind: 'VOICEMAIL',
          nodeId,
          token: this.token(),
          expiresAt: this.in(promptSec + config.maxSec + FLOW_LIMITS.playbackMarginSec * 3),
        };
        this.effects.push({
          type: 'voicemail',
          token: this.run.wait.token,
          clips,
          maxSec: config.maxSec,
          queueId: config.queueId,
        });
        return undefined;
      }
      case 'CALLBACK': {
        const config = node.config as Extract<FlowStepNode, { type: 'CALLBACK' }>['config'];
        this.run.status = 'WAITING';
        this.run.wait = { kind: 'CALLBACK', nodeId: node.nodeId, token: this.token() };
        this.effects.push({
          type: 'callback',
          token: this.run.wait.token,
          queueId: config.queueId,
        });
        return undefined;
      }
      case 'SUBFLOW':
        return this.enterSubflow(node);
      case 'END': {
        const config = node.config as Extract<FlowStepNode, { type: 'END' }>['config'];
        const goodbye = localizeAudio(config.audio, this.run.language);
        if (goodbye.length) {
          this.playAndWait(nodeId, goodbye);
          return undefined;
        }
        const text = this.render(config.text);
        if (text) this.effects.push({ type: 'message', text });
        return this.end(nodeId);
      }
    }
  }

  take(node: CompiledFlowNode, port: string, value?: FlowScalar): string {
    if (node.type === 'SURVEY' && port !== 'skipped') return this.surveyAnswer(node, port);
    return this.leave(node, port, value);
  }

  private leave(node: CompiledFlowNode, port: string, value?: FlowScalar): string {
    const target = node.next[port];
    this.trace({
      nodeId: node.nodeId,
      type: node.type,
      port,
      ...(value !== undefined ? { value } : {}),
    });
    if (!target) throw new NodeFailure('NODE_MISSING');
    return target;
  }

  /** #1372 6g the answer to a SURVEY's question (a score port), or none (`noMatch`/`timeout`) */
  private surveyAnswer(node: CompiledFlowNode, port: string): string {
    const config = node.config as SurveyConfig;
    const matched = SURVEY_SCORE_PORT.exec(port);
    const score = matched ? Number(matched[1]) : null;
    this.recordSurvey(node, score);
    if (score === null) return this.leave(node, 'noAnswer');
    if (config.assign) this.assign(config.assign, score);
    return this.leave(node, 'answered', score);
  }

  /** every question asked is kept, answered or not; a later SURVEY of this run counts it too */
  recordSurvey(node: CompiledFlowNode, score: number | null): void {
    const link = activeLink(this.root, this.run);
    this.effects.push({
      type: 'survey',
      nodeId: node.nodeId,
      kind: (node.config as SurveyConfig).kind,
      score,
      scale: SURVEY_SCALE_MAX,
      ...(link ? { subflow: { flowId: link.flowId, versionId: link.versionId } } : {}),
    });
    this.env = { ...this.env, surveyAskedAt: this.at };
  }

  private condition(node: CompiledFlowNode): string {
    const config = node.config as Extract<FlowStepNode, { type: 'CONDITION' }>['config'];
    switch (config.kind) {
      case 'BUSINESS_HOURS': {
        const schedule = this.env.businessHours?.[config.scheduleId.toLowerCase()];
        if (!schedule) throw new NodeFailure('BUSINESS_HOURS_UNAVAILABLE');
        return isWithinBusinessHours(schedule, this.env.now) ? 'open' : 'closed';
      }
      case 'QUEUE_STATUS': {
        const status = this.env.queueStatus?.[config.queueId.toLowerCase()];
        if (!status) throw new NodeFailure('QUEUE_STATUS_UNAVAILABLE');
        return compare(metricValue(status, config.metric), config.operator, config.value)
          ? 'yes'
          : 'no';
      }
      case 'EXPRESSION': {
        const sensitivePaths = Object.values(this.compiled.variables)
          .filter((v) => v.sensitive)
          .map((v) => ['vars', v.key]);
        for (const branch of config.branches) {
          const result = evaluator.evaluate({
            document: branch.expression as ExpressionDocument,
            context: { vars: this.run.vars, interaction: this.run.system },
            expectedType: 'boolean',
            sensitivePaths,
          });
          if (result.status === 'ERROR') throw new NodeFailure('EXPRESSION_FAILED');
          if (result.value === true) return branch.portId;
        }
        return 'else';
      }
    }
  }

  private enqueue(node: CompiledFlowNode): string | undefined {
    const config = node.config as Extract<FlowStepNode, { type: 'QUEUE' }>['config'];
    const queueId = this.resolve(config.queue);
    const fallbackQueueId = config.fallbackQueueId;
    const primary = typeof queueId === 'string' && UUID.test(queueId) ? queueId : undefined;
    if (!primary && !fallbackQueueId) {
      this.trace({ nodeId: node.nodeId, type: node.type, note: 'queue-unresolved' });
      return this.take(node, 'failed');
    }
    const priority = config.priority ? this.resolve(config.priority) : undefined;
    this.run.status = 'WAITING';
    this.run.wait = { kind: 'ENQUEUE', nodeId: node.nodeId, token: this.token() };
    this.effects.push({
      type: 'enqueue',
      token: this.run.wait.token,
      queueId: (primary ?? fallbackQueueId)!,
      ...(primary && fallbackQueueId ? { fallbackQueueId } : {}),
      ...(typeof priority === 'number' && Number.isFinite(priority)
        ? { priority: Math.max(0, Math.min(100, Math.round(priority))) }
        : {}),
      // #1372 6b with overflow connected the closing message plays only if the call cannot go back to its flow
      ...(config.waiting ? { waiting: this.queueWaiting(config.waiting) } : {}),
      attached: attachedData(this.root, this.run),
    });
    return undefined;
  }
}

function metricValue(status: QueueStatusSnapshot, metric: QueueMetric): number {
  switch (metric) {
    case 'AVAILABLE_AGENTS':
      return status.availableAgents;
    case 'WAITING':
      return status.waiting;
    case 'OLDEST_WAIT_SEC':
      return status.oldestWaitSec;
  }
}

function compare(left: number, operator: QueueComparison, right: number): boolean {
  switch (operator) {
    case 'gt':
      return left > right;
    case 'gte':
      return left >= right;
    case 'lt':
      return left < right;
    case 'lte':
      return left <= right;
    case 'eq':
      return left === right;
  }
}

/** Data copied to the work item when the flow hands it over (ADR-042 §9). */
export function attachedData(
  compiled: CompiledFlowV1,
  run: Pick<FlowRunState, 'vars' | 'handoff' | 'frames'>,
): FlowAttachedData {
  const shown = new Map<string, { key: string; label: string; value: FlowScalar }>();
  const reportable: Record<string, FlowScalar> = {};
  // #1372 6e inside a subflow the Agent sees what the flow and each subflow on the way show; reports count by the
  // flow's own variables only
  scopes(compiled, run).forEach(({ flow, vars }, depth) => {
    for (const declaration of Object.values(flow.variables)) {
      if (declaration.sensitive) continue;
      const value = vars[declaration.key] ?? null;
      if (declaration.showToAgent && value !== null)
        shown.set(declaration.key, {
          key: declaration.key,
          label: declaration.label ?? declaration.key,
          value,
        });
      if (declaration.reportable && depth === 0) reportable[declaration.key] = value;
    }
  });
  return {
    variables: [...shown.values()],
    reportable,
    ...(run.handoff ? { handoff: run.handoff } : {}),
  };
}

/** #1372 6e the flow given and each subflow the run is inside of, with its variables; stops at one not linked. */
function scopes(
  root: CompiledFlowV1,
  run: Pick<FlowRunState, 'vars' | 'frames'>,
): { flow: CompiledFlowV1; vars: Readonly<Record<string, FlowScalar>> }[] {
  const frames = run.frames ?? [];
  const list: { flow: CompiledFlowV1; vars: Readonly<Record<string, FlowScalar>> }[] = [];
  let flow: CompiledFlowV1 | undefined = root;
  for (let depth = 0; flow; depth += 1) {
    list.push({ flow, vars: frames[depth]?.vars ?? run.vars });
    const frame: FlowFrame | undefined = frames[depth];
    if (!frame) break;
    const linked: LinkedSubflow | undefined = flow.subflows?.[frame.nodeId];
    flow = linked?.flowId === frame.flowId ? linked.compiled : undefined;
  }
  return list;
}

/**
 * #1372 6e the flow whose nodes run now: `root` itself, or the subflow the run is inside of. Null when the run is
 * inside a subflow `root` was not linked with.
 */
/** #1372 6g the subflow link the run is in now; undefined in the run's own flow */
function activeLink(root: CompiledFlowV1, run: Pick<FlowRunState, 'frames'>) {
  let flow = root;
  let link: NonNullable<CompiledFlowV1['subflows']>[string] | undefined;
  for (const frame of run.frames ?? []) {
    link = flow.subflows?.[frame.nodeId];
    if (!link || link.flowId !== frame.flowId) return undefined;
    flow = link.compiled;
  }
  return link;
}

export function activeFlow(
  root: CompiledFlowV1,
  run: Pick<FlowRunState, 'frames'>,
): CompiledFlowV1 | null {
  let flow = root;
  for (const frame of run.frames ?? []) {
    const linked = flow.subflows?.[frame.nodeId];
    if (!linked || linked.flowId !== frame.flowId) return null;
    flow = linked.compiled;
  }
  return flow;
}

/** #1372 6e the run once it has ended: every sensitive value masked, in the flow and in each subflow it was in. */
export function maskRun<T extends Pick<FlowRunState, 'vars' | 'frames'>>(
  compiled: CompiledFlowV1,
  run: T,
): T {
  const all = scopes(compiled, run);
  // a run inside a subflow `compiled` was not linked with: which values are sensitive is not known, so none are kept
  if (all.length !== (run.frames?.length ?? 0) + 1)
    return { ...run, vars: {}, ...(run.frames ? { frames: [] } : {}) };
  const mask = (flow: CompiledFlowV1, vars: Readonly<Record<string, FlowScalar>>) => {
    const masked: Record<string, FlowScalar> = { ...vars };
    for (const { key, sensitive } of Object.values(flow.variables))
      if (sensitive && masked[key] !== null && masked[key] !== undefined) masked[key] = MASKED;
    return masked;
  };
  const frames = run.frames?.map((frame, depth) => ({
    ...frame,
    vars: mask(all[depth]!.flow, frame.vars),
  }));
  return { ...run, vars: mask(all.at(-1)!.flow, run.vars), ...(frames ? { frames } : {}) };
}

/** The variables to keep once a run has ended: what the customer gave in confidence is no longer needed. */
export function maskSensitive(
  compiled: CompiledFlowV1,
  run: Pick<FlowRunState, 'vars' | 'frames'>,
): Record<string, FlowScalar> {
  return { ...maskRun(compiled, run).vars };
}

/** When the host must deliver a `timer` event for this run, if any. */
export function nextWakeAt(run: FlowRunState): Date | null {
  return run.wait && 'expiresAt' in run.wait ? new Date(run.wait.expiresAt) : null;
}

export function isTerminal(run: FlowRunState): boolean {
  return TERMINAL.has(run.status);
}

export function startRun(
  compiled: CompiledFlowV1,
  input: StartRunInput,
  env: FlowEnvironment,
): FlowStepResult {
  const vars: Record<string, FlowScalar> = {};
  for (const declaration of Object.values(compiled.variables))
    vars[declaration.key] = declaration.defaultValue ?? null;
  const initial: FlowRunState = {
    schema: FLOW_RUN_SCHEMA,
    status: 'RUNNING',
    nodeId: null,
    wait: null,
    seq: 0,
    steps: 0,
    fallbackUsed: false,
    language: input.language,
    system: { ...input.system, language: input.language },
    vars,
    lastInputId: null,
    outcome: null,
    trace: [],
    traceDropped: 0,
    handoff: null,
    // a flow that calls subflows always records what it started with, even nothing when they could not be linked
    ...(compiled.subflows || compiled.references.subflowIds?.length
      ? { pins: subflowPins(compiled) }
      : {}),
  };
  const execution = new Execution(compiled, initial, env);
  execution.advance(compiled.entryNodeId);
  return { run: execution.run, effects: execution.effects, ignored: false };
}

/** #1372 6e the version of each subflow a linked flow calls, at any depth */
function subflowPins(root: CompiledFlowV1): Record<string, string> {
  const pins: Record<string, string> = {};
  const walk = (flow: CompiledFlowV1) => {
    for (const linked of Object.values(flow.subflows ?? {})) {
      pins[linked.flowId] = linked.versionId;
      walk(linked.compiled);
    }
  };
  walk(root);
  return pins;
}

function matchOption(
  config: Extract<Extract<FlowStepNode, { type: 'COLLECT' }>['config'], { mode: 'QUICK_REPLY' }>,
  event: Extract<FlowEvent, { type: 'input' }>,
): string | undefined {
  if (event.optionId && config.options.some((option) => option.portId === event.optionId))
    return event.optionId;
  const answer = normalizeAnswer(event.text);
  if (!answer) return undefined;
  const byIndex = /^\d{1,2}$/.test(answer) ? config.options[Number(answer) - 1] : undefined;
  if (byIndex) return byIndex.portId;
  for (const option of config.options) {
    const words = [...Object.values(option.label), ...(option.synonyms ?? [])]
      .filter((word): word is string => typeof word === 'string')
      .map(normalizeAnswer);
    if (words.includes(answer)) return option.portId;
  }
  return undefined;
}

function ignored(run: FlowRunState): FlowStepResult {
  return { run, effects: [], ignored: true };
}

export function step(
  root: CompiledFlowV1,
  run: FlowRunState,
  event: FlowEvent,
  env: FlowEnvironment,
): FlowStepResult {
  if (isTerminal(run)) return ignored(run);
  const wait = run.wait;
  // #1372 6e node ids of a wait are those of the flow running now, maybe a subflow
  const compiled = activeFlow(root, run);
  if (!compiled) {
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.trace({
      nodeId: run.nodeId ?? root.entryNodeId,
      type: 'EVENT',
      note: 'failed:SUBFLOW_UNAVAILABLE',
    });
    execution.finish('FAILED', {
      kind: 'FAILED',
      nodeId: run.nodeId,
      reason: 'SUBFLOW_UNAVAILABLE',
    });
    return { run: execution.run, effects: [], ignored: false };
  }

  if (event.type === 'abandon') {
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.trace({
      nodeId: run.nodeId ?? compiled.entryNodeId,
      type: 'EVENT',
      note: 'abandoned',
    });
    // #1372 6g a customer who leaves while asked has not answered: the question still counts
    const asking =
      run.wait?.kind === 'INPUT' ? execution.compiled.nodes[run.wait.nodeId] : undefined;
    if (asking?.type === 'SURVEY') execution.recordSurvey(asking, null);
    // the participant is told the customer left; nothing else goes out
    execution.endSession('CUSTOMER_LEFT');
    execution.finish('ENDED', { kind: 'ABANDONED', nodeId: run.nodeId });
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'timer') {
    if (!wait || !('expiresAt' in wait) || wait.token !== event.token) return ignored(run);
    if (env.now.getTime() < new Date(wait.expiresAt).getTime()) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    if (wait.kind === 'PARTICIPANT') {
      execution.guarded(wait.nodeId, () => execution.botTimeout());
      return { run: execution.run, effects: execution.effects, ignored: false };
    }
    if (wait.kind === 'CALL') {
      execution.callResult(null);
      return { run: execution.run, effects: execution.effects, ignored: false };
    }
    if (wait.kind === 'TRANSFER') {
      // the host never said whether the number answered
      const node = compiled.nodes[wait.nodeId]!;
      execution.trace({ nodeId: node.nodeId, type: node.type, note: 'transfer-lost' });
      execution.continueFrom(node.nodeId, () => execution.take(node, 'failed'));
      return { run: execution.run, effects: execution.effects, ignored: false };
    }
    if (wait.kind === 'VOICEMAIL') {
      // the host never said what became of the message
      const node = compiled.nodes[wait.nodeId]!;
      execution.trace({ nodeId: node.nodeId, type: node.type, note: 'voicemail-lost' });
      execution.continueFrom(node.nodeId, () => execution.take(node, 'failed'));
      return { run: execution.run, effects: execution.effects, ignored: false };
    }
    if (compiled.family === 'VOICE') {
      execution.voiceTimeout();
      return { run: execution.run, effects: execution.effects, ignored: false };
    }
    const node = compiled.nodes[wait.nodeId];
    execution.continueFrom(wait.nodeId, () => {
      if (!node) throw new NodeFailure('NODE_MISSING');
      return execution.take(node, 'timeout');
    });
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'playback.result') {
    const prompting = wait?.kind === 'PLAYBACK' || (wait?.kind === 'INPUT' && wait.prompting);
    if (!prompting || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.playbackEnded(event.ok);
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'digit') {
    if (compiled.family !== 'VOICE' || event.inputId === run.lastInputId) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.run.lastInputId = event.inputId;
    if (!execution.digit(event.digit)) return ignored(run);
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'queue.overflow' || event.type === 'queue.taken') {
    if (wait?.kind !== 'QUEUED' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    const node = compiled.nodes[wait.nodeId]!;
    if (event.type === 'queue.taken') {
      execution.trace({ nodeId: node.nodeId, type: node.type, note: 'taken' });
      execution.finish('HANDED_OFF', {
        kind: 'QUEUED',
        nodeId: node.nodeId,
        queueId: wait.queueId,
      });
      return { run: execution.run, effects: [], ignored: false };
    }
    execution.run.status = 'RUNNING';
    execution.run.wait = null;
    execution.continueFrom(node.nodeId, () => execution.take(node, 'overflow'));
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'voicemail.result') {
    if (wait?.kind !== 'VOICEMAIL' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    const node = compiled.nodes[wait.nodeId]!;
    const reason = event.ok ? '' : `:${String(event.reason ?? 'FAILED').slice(0, 40)}`;
    execution.trace({
      nodeId: node.nodeId,
      type: node.type,
      note: event.ok ? 'voicemail-kept' : `voicemail-failed${reason}`,
    });
    execution.continueFrom(node.nodeId, () =>
      execution.take(node, event.ok ? 'recorded' : 'failed'),
    );
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'transfer.result') {
    if (wait?.kind !== 'TRANSFER' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    const node = compiled.nodes[wait.nodeId]!;
    if (event.ok) {
      const config = node.config as Extract<FlowStepNode, { type: 'TRANSFER' }>['config'];
      execution.trace({ nodeId: node.nodeId, type: node.type, note: 'transferred' });
      execution.run.wait = null;
      execution.finish('HANDED_OFF', {
        kind: 'TRANSFERRED',
        nodeId: node.nodeId,
        number: config.number,
      });
      return { run: execution.run, effects: execution.effects, ignored: false };
    }
    const reason = `:${String(event.reason ?? 'FAILED').slice(0, 40)}`;
    execution.trace({ nodeId: node.nodeId, type: node.type, note: `transfer-failed${reason}` });
    execution.continueFrom(node.nodeId, () => execution.take(node, 'failed'));
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'callback.result') {
    if (wait?.kind !== 'CALLBACK' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    const node = compiled.nodes[wait.nodeId]!;
    const reason = event.ok ? '' : `:${String(event.reason ?? 'FAILED').slice(0, 40)}`;
    execution.trace({
      nodeId: node.nodeId,
      type: node.type,
      note: event.ok ? 'callback-booked' : `callback-failed${reason}`,
    });
    execution.continueFrom(node.nodeId, () =>
      execution.take(node, event.ok ? 'scheduled' : 'failed'),
    );
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'enqueue.result') {
    if (wait?.kind !== 'ENQUEUE' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    const node = compiled.nodes[wait.nodeId]!;
    if (event.ok) {
      const config = node.config as Extract<FlowStepNode, { type: 'QUEUE' }>['config'];
      const requested = execution.resolve(config.queue);
      const queueId =
        event.queueId ??
        (typeof requested === 'string' ? requested : (config.fallbackQueueId ?? ''));
      execution.trace({ nodeId: node.nodeId, type: node.type, note: 'queued' });
      if (node.next.overflow) {
        // #1372 6b the flow waits with the work until an Agent takes it or the wait runs out
        execution.run.status = 'SUSPENDED';
        execution.run.wait = { kind: 'QUEUED', nodeId: node.nodeId, token: event.token, queueId };
        return { run: execution.run, effects: [], ignored: false };
      }
      execution.finish('HANDED_OFF', { kind: 'QUEUED', nodeId: node.nodeId, queueId });
      return { run: execution.run, effects: [], ignored: false };
    }
    execution.trace({ nodeId: node.nodeId, type: node.type, note: 'enqueue-failed' });
    execution.continueFrom(node.nodeId, () => execution.take(node, 'failed'));
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'participant.reply' || event.type === 'participant.error') {
    if (wait?.kind !== 'PARTICIPANT' || wait.phase !== 'PARTICIPANT' || wait.token !== event.token)
      return ignored(run);
    if (event.type === 'participant.reply' && event.reply.turn !== wait.turn) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.guarded(wait.nodeId, () =>
      event.type === 'participant.reply'
        ? execution.botReply(event.reply)
        : execution.botError(event.error),
    );
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'http.result') {
    if (wait?.kind !== 'CALL' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.callResult(event);
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  // customer input
  if (wait?.kind === 'PARTICIPANT' && event.inputId !== run.lastInputId) {
    const text = event.text.normalize('NFC').trim();
    if (!text) return ignored(run);
    const execution = new Execution(root, run, env);
    execution.run.seq += 1;
    execution.run.lastInputId = event.inputId;
    execution.guarded(wait.nodeId, () =>
      execution.botInput([...text].slice(0, FLOW_LIMITS.textLength).join('')),
    );
    return { run: execution.run, effects: execution.effects, ignored: false };
  }
  if (wait?.kind !== 'INPUT' || event.inputId === run.lastInputId) return ignored(run);
  const node = compiled.nodes[wait.nodeId];
  const execution = new Execution(root, run, env);
  execution.run.seq += 1;
  execution.run.lastInputId = event.inputId;
  const config = questionOf(node);
  if (!node || !config) {
    execution.continueFrom(wait.nodeId, () => {
      throw new NodeFailure('NODE_MISSING');
    });
    return { run: execution.run, effects: execution.effects, ignored: false };
  }
  if (isVoiceCollect(config)) return ignored(run);
  const masked =
    config.mode === 'TEXT' && (config.mask === true || execution.isSensitive(config.assign));

  let port: string | undefined;
  let value: string | undefined;
  if (config.mode === 'QUICK_REPLY') {
    port = matchOption(config, event);
    value = port;
  } else {
    const text = event.text.normalize('NFC').trim();
    const length = [...text].length;
    if (
      length >= (config.minLength ?? 1) &&
      length <= (config.maxLength ?? FLOW_LIMITS.textLength)
    ) {
      port = 'done';
      value = text;
    }
  }

  execution.continueFrom(node.nodeId, () => {
    if (port === undefined) {
      if (wait.attempt < config.maxAttempts) {
        execution.trace({ nodeId: node.nodeId, type: node.type, note: 'retry' });
        execution.prompt(node, wait.attempt + 1);
        return undefined;
      }
      return execution.take(node, 'noMatch');
    }
    if (config.assign && value !== undefined) execution.assign(config.assign, value);
    return execution.take(node, port, masked ? MASKED : value);
  });
  return { run: execution.run, effects: execution.effects, ignored: false };
}
