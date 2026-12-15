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
import type { CompiledFlowNode, CompiledFlowV1 } from './compile.js';
import {
  FLOW_LIMITS,
  type DtmfKey,
  type FlowLanguage,
  type FlowScalar,
  type FlowStepNode,
  type LocalizedText,
  type QueueComparison,
  type QueueMetric,
  type ValueSource,
  type VoiceCollectConfig,
  type VoiceQueueWaiting,
} from './document.js';
import { interpolate, localize, localizeAudio, normalizeAnswer, utf8Length } from './text.js';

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
  | { readonly kind: 'ENQUEUE'; readonly nodeId: string; readonly token: string };

export type FlowOutcome =
  | { readonly kind: 'QUEUED'; readonly nodeId: string; readonly queueId: string }
  /** the flow finished the work itself; reports count it as resolved by automation */
  | { readonly kind: 'ENDED'; readonly nodeId: string }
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
  | 'TEXT_EMPTY'
  | 'AUDIO_EMPTY'
  | 'PLAYBACK_FAILED';

export interface FlowTraceEntry {
  readonly at: string;
  readonly nodeId: string;
  readonly type: CompiledFlowNode['type'] | 'EVENT';
  /** port taken out of the node */
  readonly port?: string;
  readonly note?: string;
  /** customer answer or assigned value; `[MASKED]` when sensitive */
  readonly value?: FlowScalar;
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
}

export interface QueueStatusSnapshot {
  readonly availableAgents: number;
  readonly waiting: number;
  readonly oldestWaitSec: number;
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
  | { readonly type: 'abandon' };

export interface QuickReply {
  readonly optionId: string;
  readonly label: string;
}

export interface FlowAttachedData {
  /** shown to the agent and to visual apps */
  readonly variables: readonly { key: string; label: string; value: FlowScalar }[];
  /** reporting dimensions */
  readonly reportable: Readonly<Record<string, FlowScalar>>;
}

export type FlowEffect =
  | {
      readonly type: 'message';
      readonly text: string;
      readonly quickReplies?: readonly QuickReply[];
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

function isVoiceCollect(config: CollectConfig): config is VoiceCollectConfig {
  return config.mode === 'MENU' || config.mode === 'DIGITS';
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

  constructor(
    readonly compiled: CompiledFlowV1,
    run: FlowRunState,
    readonly env: FlowEnvironment,
  ) {
    this.run = {
      ...run,
      system: { ...run.system },
      vars: { ...run.vars },
      trace: [...run.trace],
    };
  }

  private get at(): string {
    return this.env.now.toISOString();
  }

  token(): string {
    return `w${this.run.seq}.${this.run.steps}`;
  }

  trace(entry: Omit<FlowTraceEntry, 'at'>): void {
    const trace = this.run.trace as FlowTraceEntry[];
    trace.push({ at: this.at, ...entry });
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
    const config = node.config as Extract<FlowStepNode, { type: 'COLLECT' }>['config'];
    if (config.mode !== 'QUICK_REPLY') return undefined;
    return config.options.map((option) => ({
      optionId: option.portId,
      label: localize(option.label, this.run.language),
    }));
  }

  /** Sends the prompt of a COLLECT node and waits for the answer. */
  prompt(node: CompiledFlowNode, attempt: number): void {
    const config = node.config as CollectConfig;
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
    const config = node?.config as CollectConfig | undefined;
    if (node?.type !== 'COLLECT' || !config || !isVoiceCollect(config))
      throw new NodeFailure('NODE_MISSING');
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
      if (next?.kind === 'INPUT' && this.digit(key)) {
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
      if (node?.type === 'END') return this.end(wait.nodeId);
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

  end(nodeId: string): void {
    this.effects.push({ type: 'close', reason: 'FLOW_ENDED' });
    this.trace({ nodeId, type: 'END' });
    this.finish('ENDED', { kind: 'ENDED', nodeId });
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
      case 'CONDITION':
        return this.take(node, this.condition(node));
      case 'SETVAR': {
        const config = node.config as Extract<FlowStepNode, { type: 'SETVAR' }>['config'];
        for (const assignment of config.assignments)
          this.assign(assignment.var, this.resolve(assignment.value));
        return this.take(node, 'next');
      }
      case 'QUEUE':
        return this.enqueue(node);
      case 'END': {
        const config = node.config as Extract<FlowStepNode, { type: 'END' }>['config'];
        const goodbye = localizeAudio(config.audio, this.run.language);
        if (goodbye.length) {
          this.playAndWait(nodeId, goodbye);
          return undefined;
        }
        const text = this.render(config.text);
        if (text) this.effects.push({ type: 'message', text });
        this.end(nodeId);
        return undefined;
      }
    }
  }

  take(node: CompiledFlowNode, port: string, value?: FlowScalar): string {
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
      ...(config.waiting ? { waiting: this.queueWaiting(config.waiting) } : {}),
      attached: attachedData(this.compiled, this.run),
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
  run: Pick<FlowRunState, 'vars'>,
): FlowAttachedData {
  const variables: { key: string; label: string; value: FlowScalar }[] = [];
  const reportable: Record<string, FlowScalar> = {};
  for (const declaration of Object.values(compiled.variables)) {
    if (declaration.sensitive) continue;
    const value = run.vars[declaration.key] ?? null;
    if (declaration.showToAgent && value !== null)
      variables.push({ key: declaration.key, label: declaration.label ?? declaration.key, value });
    if (declaration.reportable) reportable[declaration.key] = value;
  }
  return { variables, reportable };
}

/** The variables to keep once a run has ended: what the customer gave in confidence is no longer needed. */
export function maskSensitive(
  compiled: CompiledFlowV1,
  run: Pick<FlowRunState, 'vars'>,
): Record<string, FlowScalar> {
  const vars: Record<string, FlowScalar> = { ...run.vars };
  for (const { key, sensitive } of Object.values(compiled.variables))
    if (sensitive && vars[key] !== null && vars[key] !== undefined) vars[key] = MASKED;
  return vars;
}

/** When the host must deliver a `timer` event for this run, if any. */
export function nextWakeAt(run: FlowRunState): Date | null {
  return run.wait?.kind === 'INPUT' || run.wait?.kind === 'PLAYBACK'
    ? new Date(run.wait.expiresAt)
    : null;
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
  };
  const execution = new Execution(compiled, initial, env);
  execution.advance(compiled.entryNodeId);
  return { run: execution.run, effects: execution.effects, ignored: false };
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
  compiled: CompiledFlowV1,
  run: FlowRunState,
  event: FlowEvent,
  env: FlowEnvironment,
): FlowStepResult {
  if (isTerminal(run)) return ignored(run);
  const wait = run.wait;

  if (event.type === 'abandon') {
    const execution = new Execution(compiled, run, env);
    execution.run.seq += 1;
    execution.trace({
      nodeId: run.nodeId ?? compiled.entryNodeId,
      type: 'EVENT',
      note: 'abandoned',
    });
    execution.finish('ENDED', { kind: 'ABANDONED', nodeId: run.nodeId });
    return { run: execution.run, effects: [], ignored: false };
  }

  if (event.type === 'timer') {
    if ((wait?.kind !== 'INPUT' && wait?.kind !== 'PLAYBACK') || wait.token !== event.token)
      return ignored(run);
    if (env.now.getTime() < new Date(wait.expiresAt).getTime()) return ignored(run);
    const execution = new Execution(compiled, run, env);
    execution.run.seq += 1;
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
    const execution = new Execution(compiled, run, env);
    execution.run.seq += 1;
    execution.playbackEnded(event.ok);
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'digit') {
    if (compiled.family !== 'VOICE' || event.inputId === run.lastInputId) return ignored(run);
    const execution = new Execution(compiled, run, env);
    execution.run.seq += 1;
    execution.run.lastInputId = event.inputId;
    if (!execution.digit(event.digit)) return ignored(run);
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  if (event.type === 'enqueue.result') {
    if (wait?.kind !== 'ENQUEUE' || wait.token !== event.token) return ignored(run);
    const execution = new Execution(compiled, run, env);
    execution.run.seq += 1;
    const node = compiled.nodes[wait.nodeId]!;
    if (event.ok) {
      const config = node.config as Extract<FlowStepNode, { type: 'QUEUE' }>['config'];
      const requested = execution.resolve(config.queue);
      const queueId =
        event.queueId ??
        (typeof requested === 'string' ? requested : (config.fallbackQueueId ?? ''));
      execution.trace({ nodeId: node.nodeId, type: node.type, note: 'queued' });
      execution.finish('HANDED_OFF', { kind: 'QUEUED', nodeId: node.nodeId, queueId });
      return { run: execution.run, effects: [], ignored: false };
    }
    execution.trace({ nodeId: node.nodeId, type: node.type, note: 'enqueue-failed' });
    execution.continueFrom(node.nodeId, () => execution.take(node, 'failed'));
    return { run: execution.run, effects: execution.effects, ignored: false };
  }

  // customer input
  if (wait?.kind !== 'INPUT' || event.inputId === run.lastInputId) return ignored(run);
  const node = compiled.nodes[wait.nodeId];
  const execution = new Execution(compiled, run, env);
  execution.run.seq += 1;
  execution.run.lastInputId = event.inputId;
  if (!node || node.type !== 'COLLECT') {
    execution.continueFrom(wait.nodeId, () => {
      throw new NodeFailure('NODE_MISSING');
    });
    return { run: execution.run, effects: execution.effects, ignored: false };
  }
  const config = node.config as CollectConfig;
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
