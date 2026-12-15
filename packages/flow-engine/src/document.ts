/**
 * Flow authoring document V1 (ADR-042 §4, §8).
 *
 * Same shape as the Journey authoring document: exits are named ports, edges reference
 * `nodeId` + `portId`, and canvas positions live only in `layout`, which the runtime never reads.
 * The document is data from a tenant admin: every field is validated by `compileFlow` before use.
 */
import type { ExpressionDocument } from '@d-contact/cxa-contracts';

export const FLOW_SCHEMA_VERSION = 'FLOW_AUTHORING_V1' as const;
export const FLOW_COMPILER_VERSION = 1 as const;

export const FLOW_FAMILIES = ['CHAT', 'VOICE'] as const;
export type FlowFamily = (typeof FLOW_FAMILIES)[number];

export const FLOW_LANGUAGES = ['th', 'en'] as const;
export type FlowLanguage = (typeof FLOW_LANGUAGES)[number];

/** ADR-042 §5 limits */
export const FLOW_LIMITS = Object.freeze({
  nodes: 200,
  stepsPerRun: 500,
  /** node executions inside one `step` call without reaching a wait */
  stepsPerCall: 100,
  variablesBytes: 64 * 1024,
  variables: 64,
  textLength: 2_000,
  quickReplyOptions: 13,
  quickReplyLabelLength: 20,
  collectTimeoutSecMin: 10,
  collectTimeoutSecMax: 1_800,
  collectAttemptsMax: 5,
  traceEntries: 200,
  documentBytes: 512 * 1024,
  /** VOICE: clips played one after another in one prompt, per language */
  audioClips: 10,
  /** VOICE: seconds a caller has to press a key once the prompt has ended */
  voiceTimeoutSecMin: 1,
  voiceTimeoutSecMax: 60,
  interDigitSecMax: 20,
  digitsMax: 32,
  /** VOICE: how long a playback may stay unconfirmed when the host does not know its length */
  playbackGuardSec: 600,
  /** VOICE: added to a known length before a playback counts as lost */
  playbackMarginSec: 10,
  queueWaitSecMin: 30,
  queueWaitSecMax: 3_600,
} as const);

export type LocalizedText = Partial<Record<FlowLanguage, string>>;

/** VOICE: ids of uploaded prompt files, played in order (ADR-042 §11) */
export type LocalizedAudio = Partial<Record<FlowLanguage, readonly string[]>>;

/** the twelve keys of a phone */
export const DTMF_KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '#'] as const;
export type DtmfKey = (typeof DTMF_KEYS)[number];

export type FlowScalar = string | number | boolean | null;

export type FlowVariableType = 'string' | 'number' | 'boolean';

export interface FlowVariableDeclaration {
  readonly key: string;
  readonly type: FlowVariableType;
  readonly label?: string;
  /** copied to the work item's attached data when the flow hands the work to a queue */
  readonly showToAgent?: boolean;
  /** usable as a reporting dimension */
  readonly reportable?: boolean;
  /** masked in trace and never attached for the agent or sent to external participants */
  readonly sensitive?: boolean;
  readonly defaultValue?: FlowScalar;
}

/** A setting given either as a fixed value or read from a declared variable (Zoom's value-source pattern). */
export type ValueSource<T extends FlowScalar> = { readonly value: T } | { readonly var: string };

export interface QuickReplyOption {
  readonly portId: string;
  readonly label: LocalizedText;
  /** extra words that select this option when typed (case-insensitive, whole message) */
  readonly synonyms?: readonly string[];
}

export interface VoiceMenuOption {
  readonly portId: string;
  readonly key: DtmfKey;
  /** for people reading the flow; never spoken */
  readonly label?: string;
  /** continues the call in this language */
  readonly language?: FlowLanguage;
}

interface VoiceCollectBase {
  readonly audio: LocalizedAudio;
  readonly retryAudio?: LocalizedAudio;
  /** counted from the end of the prompt */
  readonly timeoutSec: number;
  readonly maxAttempts: number;
  /** false = keys pressed while the prompt plays are not taken; default true */
  readonly interruptible?: boolean;
}

export interface VoiceMenuConfig extends VoiceCollectBase {
  readonly mode: 'MENU';
  readonly options: readonly VoiceMenuOption[];
  readonly assign?: string;
}

export interface VoiceDigitsConfig extends VoiceCollectBase {
  readonly mode: 'DIGITS';
  readonly assign: string;
  readonly minDigits: number;
  readonly maxDigits: number;
  /** key that ends the number early; it is not part of the answer */
  readonly terminator?: '#' | '*';
  readonly interDigitSec: number;
  /** masks the answer in trace regardless of the variable flag */
  readonly mask?: boolean;
}

export type VoiceCollectConfig = VoiceMenuConfig | VoiceDigitsConfig;

/** VOICE: what an answered caller hears in the queue and for how long */
export interface VoiceQueueWaiting {
  readonly maxWaitSec: number;
  /** repeated until an agent answers */
  readonly audio?: LocalizedAudio;
  /** played before the call is hung up when nobody answered within `maxWaitSec` */
  readonly timeoutAudio?: LocalizedAudio;
}

export interface ExpressionBranch {
  readonly portId: string;
  readonly label?: string;
  readonly expression: ExpressionDocument;
}

export type QueueMetric = 'AVAILABLE_AGENTS' | 'WAITING' | 'OLDEST_WAIT_SEC';
export type QueueComparison = 'gt' | 'gte' | 'lt' | 'lte' | 'eq';

export interface FlowTriggerNode {
  readonly nodeId: string;
  readonly type: 'TRIGGER';
  readonly label?: string;
}

interface NodeBase {
  readonly nodeId: string;
  readonly label?: string;
}

export type FlowStepNode = NodeBase &
  (
    | {
        readonly type: 'PLAY';
        readonly config:
          | { readonly text: LocalizedText; readonly audio?: undefined }
          /** VOICE; a key pressed during an interruptible prompt (default false) skips it and answers the next menu */
          | {
              readonly audio: LocalizedAudio;
              readonly interruptible?: boolean;
              readonly text?: undefined;
            };
      }
    | {
        readonly type: 'COLLECT';
        readonly config:
          | {
              readonly mode: 'QUICK_REPLY';
              readonly prompt: LocalizedText;
              readonly options: readonly QuickReplyOption[];
              readonly retryPrompt?: LocalizedText;
              readonly assign?: string;
              readonly timeoutSec: number;
              readonly maxAttempts: number;
            }
          | {
              readonly mode: 'TEXT';
              readonly prompt: LocalizedText;
              readonly retryPrompt?: LocalizedText;
              readonly assign: string;
              readonly minLength?: number;
              readonly maxLength?: number;
              readonly timeoutSec: number;
              readonly maxAttempts: number;
              /** masks the answer in trace regardless of the variable flag */
              readonly mask?: boolean;
            }
          | VoiceCollectConfig;
      }
    | {
        readonly type: 'CONDITION';
        readonly config:
          | { readonly kind: 'BUSINESS_HOURS'; readonly scheduleId: string }
          | { readonly kind: 'EXPRESSION'; readonly branches: readonly ExpressionBranch[] }
          | {
              readonly kind: 'QUEUE_STATUS';
              readonly queueId: string;
              readonly metric: QueueMetric;
              readonly operator: QueueComparison;
              readonly value: number;
            };
      }
    | {
        readonly type: 'SETVAR';
        readonly config: {
          readonly assignments: readonly {
            readonly var: string;
            readonly value: ValueSource<FlowScalar>;
          }[];
        };
      }
    | {
        readonly type: 'QUEUE';
        readonly config: {
          readonly queue: ValueSource<string>;
          readonly fallbackQueueId?: string;
          readonly priority?: ValueSource<number>;
          /** VOICE only, required there */
          readonly waiting?: VoiceQueueWaiting;
        };
      }
    | {
        readonly type: 'END';
        readonly config: {
          readonly text?: LocalizedText;
          /** VOICE: played before the call is hung up */
          readonly audio?: LocalizedAudio;
        };
      }
  );

export type FlowStepNodeType = FlowStepNode['type'];
export type FlowNode = FlowTriggerNode | FlowStepNode;

export interface FlowEdge {
  readonly edgeId: string;
  readonly source: { readonly nodeId: string; readonly portId: string };
  readonly target: { readonly nodeId: string };
}

export interface FlowDocumentV1 {
  readonly schemaVersion: typeof FLOW_SCHEMA_VERSION;
  readonly family: FlowFamily;
  readonly variables: readonly FlowVariableDeclaration[];
  readonly trigger: FlowTriggerNode;
  readonly nodes: readonly FlowStepNode[];
  readonly edges: readonly FlowEdge[];
  readonly settings: { readonly fallbackNodeId: string };
  readonly layout?: {
    readonly nodes?: Readonly<Record<string, { readonly x: number; readonly y: number }>>;
  };
}

/** Node types available per family in this compiler version (ADR-042 §6). */
export const FLOW_NODE_TYPES_BY_FAMILY: Readonly<Record<FlowFamily, readonly FlowStepNodeType[]>> =
  Object.freeze({
    CHAT: ['PLAY', 'COLLECT', 'CONDITION', 'SETVAR', 'QUEUE', 'END'],
    VOICE: ['PLAY', 'COLLECT', 'CONDITION', 'SETVAR', 'QUEUE', 'END'],
  });

/** Output ports of a node, derived from its type and config. */
export function outputPorts(node: FlowNode): readonly string[] {
  switch (node.type) {
    case 'TRIGGER':
    case 'PLAY':
    case 'SETVAR':
      return ['next'];
    case 'COLLECT':
      return node.config.mode === 'QUICK_REPLY' || node.config.mode === 'MENU'
        ? [...node.config.options.map((option) => option.portId), 'noMatch', 'timeout']
        : ['done', 'noMatch', 'timeout'];
    case 'CONDITION':
      switch (node.config.kind) {
        case 'BUSINESS_HOURS':
          return ['open', 'closed'];
        case 'EXPRESSION':
          return [...node.config.branches.map((branch) => branch.portId), 'else'];
        case 'QUEUE_STATUS':
          return ['yes', 'no'];
      }
      return [];
    case 'QUEUE':
      // round 6 adds overflow / routingFailed / completed (ADR-042 §7)
      return ['failed'];
    case 'END':
      return [];
  }
}

/** Ports generated by the system that an option or branch may not reuse. */
export const RESERVED_PORT_IDS = Object.freeze([
  'next',
  'noMatch',
  'timeout',
  'done',
  'else',
  'open',
  'closed',
  'yes',
  'no',
  'failed',
]);
