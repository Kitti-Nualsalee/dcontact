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
  /** #1372 6c VOICEMAIL: seconds a caller may speak */
  voicemailSecMin: 5,
  voicemailSecMax: 180,
  /** #1372 6d TRANSFER: seconds the outside number may ring before the step gives up */
  transferRingSecMin: 10,
  transferRingSecMax: 60,
  queueWaitSecMax: 3_600,
  /** BOT: seconds a participant has to answer one turn */
  botTurnSecMin: 3,
  botTurnSecMax: 60,
  /** BOT: seconds the customer has to answer the participant */
  botIdleSecMin: 10,
  botIdleSecMax: 1_800,
  /** BOT: the whole session, counted from its start */
  botSessionSecMin: 30,
  botSessionSecMax: 7_200,
  /** BOT in a voice flow: a call on the outside line costs per minute (#1365) */
  botVoiceSessionSecMax: 900,
  botTurnsMax: 50,
  /** BOT: customer messages kept while the participant is still answering */
  botPendingInputs: 5,
  /** BOT and API: values sent out and taken back per node */
  exchangeFields: 20,
  /** API: plan §5.5 */
  apiTimeoutMsMin: 200,
  apiTimeoutMsMax: 3_000,
  apiRetriesMax: 2,
  apiPathLength: 500,
  apiResultPathLength: 200,
  /** #1372 6e subflows called inside one another below the main flow (flow-engine.md §5.3) */
  subflowDepth: 3,
  /** #1372 6f a data table: columns besides the key, rows, characters in a key or a value */
  dataTableColumns: 10,
  dataTableRows: 1_000,
  dataTableValueLength: 200,
  /** #1372 6f the rows of a table as JSON, in UTF-8 bytes: under what the API takes in one request */
  dataTableBytes: 4_000_000,
  /** #1372 6g SURVEY: days the same customer is not asked again (ADR-012 §5) */
  surveySuppressDaysMax: 365,
  surveySuppressDaysDefault: 30,
} as const);

/** #1372 6g the scale of a survey question: CSAT, 1 (very unhappy) to 5 (very happy) */
export const SURVEY_SCALE_MAX = 5;
/** #1372 6g the ports a SURVEY leaves by; the options of the question are `score1`..`score5` inside it */
export const SURVEY_SCORE_PORT = /^score([1-5])$/;

/** #1372 6f the type of a value in a data table column, as variables have */
export type DataTableColumnType = 'string' | 'number' | 'boolean';

/** #1372 6f a column of a data table, besides its key */
export interface DataTableColumn {
  readonly key: string;
  readonly label?: string;
  readonly type: DataTableColumnType;
}

/**
 * #1372 6f how a LOOKUP compares the key it was given with the keys of the table: spaces around it and the case of
 * Latin letters do not count, so "BKK " finds "bkk"
 */
export function dataTableKey(value: unknown): string {
  return String(value ?? '')
    .normalize('NFC')
    .trim()
    .toLowerCase();
}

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

/** #1372 6g the question of a SURVEY: CHAT has `prompt`, VOICE has `audio` (the keys are 1-5) */
export interface SurveyConfig {
  readonly kind: 'CSAT';
  readonly prompt?: LocalizedText;
  readonly retryPrompt?: LocalizedText;
  readonly audio?: LocalizedAudio;
  readonly retryAudio?: LocalizedAudio;
  /** CHAT: seconds to answer (as COLLECT); VOICE: counted from the end of the prompt */
  readonly timeoutSec: number;
  readonly maxAttempts: number;
  /** a number variable that keeps the score */
  readonly assign?: string;
  /** 1-100: the share of runs that are asked; the rest leave by `skipped` */
  readonly samplePercent: number;
  /** 0 = asked every time */
  readonly suppressDays: number;
}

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

/** BOT/API: a variable sent out under `name`; a sensitive one needs `allowSensitive` (ADR-042 §9). */
export interface ExchangeInput {
  readonly name: string;
  readonly var: string;
  readonly allowSensitive?: boolean;
}

/** BOT: an output of the participant taken into a variable when its type matches. */
export interface ExchangeOutput {
  readonly name: string;
  readonly var: string;
}

/** API: a value read from the JSON answer by a dot path (`data.items.0.status`). */
export interface ApiResultMapping {
  readonly path: string;
  readonly var: string;
}

export type ApiMethod = 'GET' | 'POST';

/** #1372 6a: what an IDENTIFY step may copy from the customer it found */
export type CustomerField = 'name' | 'company' | 'vip';
export const CUSTOMER_FIELDS: readonly CustomerField[] = Object.freeze(['name', 'company', 'vip']);
/** the variable type each customer field fills */
export const CUSTOMER_FIELD_TYPES: Readonly<Record<CustomerField, FlowVariableType>> =
  Object.freeze({
    name: 'string',
    company: 'string',
    vip: 'boolean',
  });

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
        /** hands the conversation to an automation participant (ADR-042 §10) */
        readonly type: 'BOT';
        readonly config: {
          readonly participantId: string;
          readonly inputs?: readonly ExchangeInput[];
          readonly outputs?: readonly ExchangeOutput[];
          readonly turnTimeoutSec: number;
          /** CHAT only, required there: a voice bot talks on the line, not in turns */
          readonly idleTimeoutSec?: number;
          readonly sessionTimeoutSec: number;
          /** CHAT only, required there */
          readonly maxTurns?: number;
        };
      }
    | {
        /** calls a registered outside endpoint and reads values from its answer (plan §5.5) */
        readonly type: 'API';
        readonly config: {
          readonly connectionId: string;
          readonly method: ApiMethod;
          /** appended to the endpoint's base URL; `{{vars.x}}` values are URL-encoded */
          readonly path?: string;
          /** POST: sent as a JSON object */
          readonly body?: readonly ExchangeInput[];
          readonly timeoutMs: number;
          readonly retries: number;
          readonly results?: readonly ApiResultMapping[];
        };
      }
    | {
        /**
         * #1372 6a: looks the customer up by the identity the work came with (the caller's number, the LINE user,
         * or the customer a chat is already linked to). It reads only: the work is not linked to the customer
         */
        readonly type: 'IDENTIFY';
        readonly config: {
          readonly assign?: readonly { readonly field: CustomerField; readonly var: string }[];
        };
      }
    | {
        /**
         * #1372 6c VOICE: the caller asks to be called back instead of waiting. The host books a callback on the
         * caller's number for the team of `queueId`, which dials it from its callback list (#1061). It goes on by
         * `scheduled` once booked (or when one is already open for the customer), otherwise by `failed`
         */
        readonly type: 'CALLBACK';
        readonly config: { readonly queueId: string };
      }
    | {
        /**
         * #1372 6c VOICE: the caller leaves a message. The prompt plays, then a tone, then up to `maxSec` seconds are
         * recorded (# or hanging up ends it). The message goes to the team of `queueId` with a callback on the
         * caller's number (as CALLBACK books one). `recorded` once it is kept, `failed` when the caller cannot be
         * called back, said nothing or the recording failed
         */
        readonly type: 'VOICEMAIL';
        readonly config: {
          readonly audio?: LocalizedAudio;
          readonly maxSec: number;
          readonly queueId: string;
        };
      }
    | {
        /**
         * #1372 6d VOICE: the call goes to an outside number (a branch, a partner) over the tenant's outside route,
         * with the tenant's caller ID. The prompt plays, the caller hears ringing, and once the number answers the
         * caller is joined to it and the flow ends (`TRANSFERRED`). `failed` when it is not answered within `ringSec`,
         * is busy, or the tenant may not call it. The number is the Admin's, never one the caller entered
         */
        readonly type: 'TRANSFER';
        readonly config: {
          readonly audio?: LocalizedAudio;
          readonly number: string;
          readonly ringSec: number;
        };
      }
    | {
        /**
         * #1372 6f finds the row of a data table the tenant keeps (`tableId`) whose key equals `key`
         * (`dataTableKey`), and copies columns of it into variables. No row, or no key: `notFound`
         */
        readonly type: 'LOOKUP';
        readonly config: {
          readonly tableId: string;
          readonly key: ValueSource<FlowScalar>;
          readonly assign?: readonly { readonly column: string; readonly var: string }[];
        };
      }
    | {
        /**
         * #1372 6e runs a published subflow (`FlowDocumentV1.kind` SUBFLOW) of the same family, then goes on by
         * `done` when it reaches an END. Only the values named here cross: `inputs` set the subflow's contract
         * inputs from this flow, `outputs` copy its contract outputs into this flow's variables. The run keeps the
         * subflow version it started with (flow-engine.md §5.3)
         */
        readonly type: 'SUBFLOW';
        readonly config: {
          readonly flowId: string;
          readonly inputs?: readonly {
            readonly key: string;
            readonly source: ValueSource<FlowScalar>;
          }[];
          readonly outputs?: readonly { readonly key: string; readonly var: string }[];
        };
      }
    | {
        /**
         * #1372 6g asks the customer how satisfied they are, 1-5 (CSAT, ADR-012), as buttons in a chat or keys on
         * a call, and keeps the answer for the team. `answered` with the score (also into `assign`), `noAnswer`
         * when the customer does not answer, and `skipped` without asking when this customer was asked in the last
         * `suppressDays` days or the run is not in the `samplePercent` asked
         */
        readonly type: 'SURVEY';
        readonly config: SurveyConfig;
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

/** #1372 6e what a subflow takes and gives back; each key is one of its declared variables */
export interface FlowSubflowContract {
  readonly inputs: readonly { readonly key: string; readonly required?: boolean }[];
  readonly outputs: readonly { readonly key: string }[];
}

export interface FlowDocumentV1 {
  readonly schemaVersion: typeof FLOW_SCHEMA_VERSION;
  readonly family: FlowFamily;
  /** #1372 6e SUBFLOW: called from other flows only, never bound to an entry point; absent means FLOW */
  readonly kind?: 'FLOW' | 'SUBFLOW';
  /** SUBFLOW only */
  readonly contract?: FlowSubflowContract;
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
    CHAT: [
      'PLAY',
      'COLLECT',
      'CONDITION',
      'SETVAR',
      'IDENTIFY',
      'LOOKUP',
      'BOT',
      'API',
      'QUEUE',
      'SUBFLOW',
      'SURVEY',
      'END',
    ],
    // a voice BOT hands the call to a voice bot over SIP (`VOICE_SIP`, #1365)
    VOICE: [
      'PLAY',
      'COLLECT',
      'CONDITION',
      'SETVAR',
      'IDENTIFY',
      'LOOKUP',
      'BOT',
      'QUEUE',
      'CALLBACK',
      'VOICEMAIL',
      'TRANSFER',
      'SUBFLOW',
      'SURVEY',
      'END',
    ],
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
    case 'BOT':
      return ['resolved', 'handoff', 'failed', 'timeout'];
    case 'API':
      return ['success', 'failed'];
    case 'IDENTIFY':
    case 'LOOKUP':
      return ['found', 'notFound'];
    case 'QUEUE':
      // #1372 6b a voice queue with a wait limit may go on in the flow when nobody answered in time (ADR-042 §7)
      return node.config.waiting ? ['failed', 'overflow'] : ['failed'];
    case 'CALLBACK':
      return ['scheduled', 'failed'];
    case 'VOICEMAIL':
      return ['recorded', 'failed'];
    case 'TRANSFER':
      // answered: the caller is with the number and the flow is over
      return ['failed'];
    case 'SUBFLOW':
      return ['done'];
    case 'SURVEY':
      return ['answered', 'noAnswer', 'skipped'];
    case 'END':
      return [];
  }
}

/**
 * #1372 6b ports a node may leave unconnected: the step then behaves as it did without them. A queue's `overflow`
 * left open ends the call at its wait limit, as the queue always did (ADR-042 §7).
 */
export function isOptionalPort(node: FlowNode, portId: string): boolean {
  return node.type === 'QUEUE' && portId === 'overflow';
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
  'found',
  'notFound',
  'overflow',
  'scheduled',
  'recorded',
  'answered',
  'noAnswer',
  'skipped',
]);

/** Every step node type the compiler knows, in the order the Designer lists them. */
export const FLOW_STEP_NODE_TYPES: readonly FlowStepNodeType[] = Object.freeze([
  'PLAY',
  'COLLECT',
  'CONDITION',
  'SETVAR',
  'IDENTIFY',
  'LOOKUP',
  'BOT',
  'API',
  'QUEUE',
  'CALLBACK',
  'VOICEMAIL',
  'TRANSFER',
  'SUBFLOW',
  'SURVEY',
  'END',
]);

/**
 * #1372 6d a number a TRANSFER may call: Thai national or E.164, as an Agent's outside call (#1126,
 * `OUTBOUND_EXTERNAL_NUMBER` of @d-contact/shared, which this package does not depend on)
 */
export const TRANSFER_NUMBER = /^(?:0[1-9][0-9]{7,8}|\+[1-9][0-9]{7,14})$/;
