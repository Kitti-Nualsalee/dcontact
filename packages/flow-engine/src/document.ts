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
} as const);

export type LocalizedText = Partial<Record<FlowLanguage, string>>;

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
    | { readonly type: 'PLAY'; readonly config: { readonly text: LocalizedText } }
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
            };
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
        };
      }
    | { readonly type: 'END'; readonly config: { readonly text?: LocalizedText } }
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
    // round 3 adds voice playback, DTMF collection and managed queueing
    VOICE: [],
  });

/** Output ports of a node, derived from its type and config. */
export function outputPorts(node: FlowNode): readonly string[] {
  switch (node.type) {
    case 'TRIGGER':
    case 'PLAY':
    case 'SETVAR':
      return ['next'];
    case 'COLLECT':
      return node.config.mode === 'QUICK_REPLY'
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
