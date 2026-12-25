/**
 * Validates a flow authoring document and compiles it into the runtime form (ADR-042 §5).
 *
 * The input is untrusted JSON from a tenant admin. Publishing is refused while any `error`
 * diagnostic remains; `warning` diagnostics are shown in the designer but do not block.
 * References to tenant data (queues, schedules) are only collected here: the API checks
 * that they exist and are usable, because this package does no I/O.
 */
import type { ExpressionDocument, ExpressionNode } from '@d-contact/cxa-contracts';
import { DcExprEvaluator } from '@d-contact/expression';
import {
  CUSTOMER_FIELDS,
  CUSTOMER_FIELD_TYPES,
  DTMF_KEYS,
  FLOW_COMPILER_VERSION,
  FLOW_FAMILIES,
  FLOW_LANGUAGES,
  FLOW_LIMITS,
  TRANSFER_NUMBER,
  FLOW_NODE_TYPES_BY_FAMILY,
  FLOW_SCHEMA_VERSION,
  FLOW_STEP_NODE_TYPES,
  RESERVED_PORT_IDS,
  isOptionalPort,
  outputPorts,
  type CustomerField,
  type FlowDocumentV1,
  type FlowFamily,
  type FlowNode,
  type FlowScalar,
  type FlowStepNode,
  type FlowSubflowContract,
  type FlowVariableDeclaration,
  type FlowVariableType,
  type LocalizedText,
  type ValueSource,
} from './document.js';
import { placeholders, utf8Length } from './text.js';

export type FlowDiagnosticCode =
  | 'DOCUMENT_INVALID'
  | 'DOCUMENT_TOO_LARGE'
  | 'NODE_ID_INVALID'
  | 'NODE_ID_DUPLICATE'
  | 'NODE_TYPE_UNKNOWN'
  | 'NODE_TYPE_NOT_IN_FAMILY'
  | 'TOO_MANY_NODES'
  | 'CONFIG_INVALID'
  | 'TEXT_MISSING'
  | 'TEXT_TOO_LONG'
  | 'AUDIO_MISSING'
  /** raised by the host, which knows the files: a prompt file is in another language than its slot */
  | 'PROMPT_LANGUAGE'
  | 'KEY_DUPLICATE'
  | 'PORT_ID_INVALID'
  | 'PORT_ID_DUPLICATE'
  | 'PORT_UNCONNECTED'
  | 'PORT_UNKNOWN'
  | 'PORT_CONNECTED_TWICE'
  | 'EDGE_INVALID'
  | 'EDGE_TARGET_UNKNOWN'
  | 'EDGE_TARGET_TRIGGER'
  | 'FALLBACK_MISSING'
  | 'FALLBACK_INVALID'
  | 'CYCLE_WITHOUT_WAIT'
  | 'NODE_UNREACHABLE'
  | 'VARIABLE_INVALID'
  | 'VARIABLE_DUPLICATE'
  | 'VARIABLE_UNDECLARED'
  | 'VARIABLE_TYPE_MISMATCH'
  | 'TOO_MANY_VARIABLES'
  | 'SYSTEM_KEY_UNKNOWN'
  | 'EXPRESSION_INVALID'
  /** a sensitive variable would leave the system without being allowed one by one */
  | 'SENSITIVE_NOT_ALLOWED'
  /** a sensitive value copied into a variable that is not: it loses its protection */
  | 'SENSITIVE_COPIED'
  /** #1372 6a a customer's name or company kept in a variable reports count by */
  | 'CUSTOMER_DATA_REPORTED'
  /** #1372 6e raised by the linker or the host: a SUBFLOW node cannot call the flow it names */
  | 'SUBFLOW_UNAVAILABLE'
  | 'SUBFLOW_RECURSION'
  | 'SUBFLOW_TOO_DEEP'
  | 'SUBFLOW_CONTRACT';

export interface FlowDiagnostic {
  readonly code: FlowDiagnosticCode;
  readonly severity: 'error' | 'warning';
  readonly nodeId?: string;
  readonly portId?: string;
  /** JSON path inside the document, for the designer to focus the field */
  readonly path?: string;
  readonly message: string;
}

export interface CompiledFlowNode {
  readonly nodeId: string;
  readonly type: FlowNode['type'];
  readonly label?: string;
  readonly config: FlowStepNode['config'] | Record<string, never>;
  /** port → next nodeId; every output port is present */
  readonly next: Readonly<Record<string, string>>;
}

/** #1372 6e a subflow's contract with the type of each value, as the caller sees it */
export interface CompiledSubflowContract {
  readonly inputs: readonly {
    readonly key: string;
    readonly type: FlowVariableType;
    readonly required: boolean;
    readonly sensitive: boolean;
  }[];
  readonly outputs: readonly {
    readonly key: string;
    readonly type: FlowVariableType;
    readonly sensitive: boolean;
  }[];
}

/** #1372 6e the version of a subflow a SUBFLOW node runs; set by `linkSubflows`, never stored */
export interface LinkedSubflow {
  readonly flowId: string;
  readonly versionId: string;
  readonly compiled: CompiledFlowV1;
}

export interface CompiledFlowV1 {
  readonly compilerVersion: typeof FLOW_COMPILER_VERSION;
  readonly family: FlowFamily;
  /** #1372 6e present on a subflow only */
  readonly kind?: 'SUBFLOW';
  readonly contract?: CompiledSubflowContract;
  /**
   * #1372 6e keyed by SUBFLOW nodeId: the subflow each one runs. Only on a linked flow, the one the host gives the
   * engine; compiling never sets it
   */
  readonly subflows?: Readonly<Record<string, LinkedSubflow>>;
  readonly entryNodeId: string;
  readonly fallbackNodeId: string;
  readonly nodes: Readonly<Record<string, CompiledFlowNode>>;
  readonly variables: Readonly<Record<string, FlowVariableDeclaration>>;
  readonly references: {
    readonly queueIds: readonly string[];
    readonly businessHoursIds: readonly string[];
    /** VOICE only: prompt files the host must be able to play */
    readonly promptAssetIds?: readonly string[];
    /** BOT nodes: participants the host must find active */
    readonly participantIds?: readonly string[];
    /** API nodes: registered endpoints the host must find active */
    readonly connectionIds?: readonly string[];
    /** #1372 IDENTIFY nodes: the host loads the customer (`FlowEnvironment.customer`) */
    readonly identifiesCustomer?: true;
    /** #1372 6e SUBFLOW nodes: flow ids (lowercase) the host links before running */
    readonly subflowIds?: readonly string[];
    /** #1372 6f LOOKUP nodes: data tables (lowercase ids) the host loads (`FlowEnvironment.dataTables`) */
    readonly dataTableIds?: readonly string[];
    /** #1372 6g SURVEY nodes: the host loads when the customer was last asked (`FlowEnvironment.surveyAskedAt`) */
    readonly asksSurvey?: true;
  };
}

export type CompileFlowResult =
  | { readonly ok: true; readonly compiled: CompiledFlowV1; readonly diagnostics: FlowDiagnostic[] }
  | { readonly ok: false; readonly diagnostics: FlowDiagnostic[] };

/** System values a flow may read; set by the host when the run starts. */
export const FLOW_SYSTEM_KEYS: Readonly<Record<FlowFamily, readonly string[]>> = Object.freeze({
  CHAT: ['channel', 'language', 'entryPointId', 'customerName'],
  VOICE: ['channel', 'language', 'entryPointId', 'callerNumber', 'dialedNumber'],
});

const ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const VARIABLE_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/;
const EXCHANGE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** a dot path into a JSON answer: names and array indexes */
const RESULT_PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VARIABLE_TYPES: readonly FlowVariableType[] = ['string', 'number', 'boolean'];
const STRUCTURAL_EXPRESSION_ERRORS = new Set([
  'INVALID_EXPRESSION',
  'UNSUPPORTED_VERSION',
  'LIMIT_EXCEEDED',
  'FORBIDDEN_REFERENCE',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalarType(value: unknown): FlowVariableType | 'null' | undefined {
  if (value === null) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number' && Number.isFinite(value)) return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return undefined;
}

function isPositiveInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

class Collector {
  readonly diagnostics: FlowDiagnostic[] = [];

  error(code: FlowDiagnosticCode, message: string, at: Partial<FlowDiagnostic> = {}): void {
    this.diagnostics.push({ code, severity: 'error', message, ...at });
  }

  warning(code: FlowDiagnosticCode, message: string, at: Partial<FlowDiagnostic> = {}): void {
    this.diagnostics.push({ code, severity: 'warning', message, ...at });
  }

  get hasErrors(): boolean {
    return this.diagnostics.some((d) => d.severity === 'error');
  }
}

interface Scope {
  readonly family: FlowFamily;
  readonly variables: Map<string, FlowVariableDeclaration>;
  readonly queueIds: Set<string>;
  readonly businessHoursIds: Set<string>;
  readonly promptAssetIds: Set<string>;
  readonly participantIds: Set<string>;
  readonly connectionIds: Set<string>;
  readonly subflowIds: Set<string>;
  readonly dataTableIds: Set<string>;
  identifies: boolean;
  surveys: boolean;
  readonly out: Collector;
}

function checkText(
  scope: Scope,
  value: unknown,
  at: { nodeId: string; path: string },
  required: boolean,
): value is LocalizedText {
  if (value === undefined && !required) return true;
  if (!isRecord(value)) {
    scope.out.error('CONFIG_INVALID', 'text must be an object keyed by language', at);
    return false;
  }
  let present = 0;
  for (const [language, text] of Object.entries(value)) {
    if (!(FLOW_LANGUAGES as readonly string[]).includes(language)) {
      scope.out.error('CONFIG_INVALID', `unsupported language ${language}`, at);
      continue;
    }
    if (typeof text !== 'string') {
      scope.out.error('CONFIG_INVALID', 'text must be a string', at);
      continue;
    }
    if (text.trim()) present += 1;
    if (text.length > FLOW_LIMITS.textLength)
      scope.out.error('TEXT_TOO_LONG', `text is longer than ${FLOW_LIMITS.textLength}`, at);
    for (const ref of placeholders(text)) {
      if (ref.scope === 'vars' && !scope.variables.has(ref.key))
        scope.out.error('VARIABLE_UNDECLARED', `variable ${ref.key} is not declared`, at);
      if (ref.scope === 'system' && !FLOW_SYSTEM_KEYS[scope.family].includes(ref.key))
        scope.out.error('SYSTEM_KEY_UNKNOWN', `system.${ref.key} is not available`, at);
    }
  }
  if (required && present === 0) {
    scope.out.error('TEXT_MISSING', 'text is required in at least one language', at);
    return false;
  }
  return true;
}

/** VOICE: uploaded prompt files per language; the API checks that they exist and are ready. */
function checkAudio(
  scope: Scope,
  value: unknown,
  at: { nodeId: string; path: string },
  required: boolean,
): void {
  if (value === undefined && !required) return;
  if (!isRecord(value)) {
    scope.out.error('AUDIO_MISSING', 'audio must list prompt files by language', at);
    return;
  }
  let present = 0;
  for (const [language, clips] of Object.entries(value)) {
    if (!(FLOW_LANGUAGES as readonly string[]).includes(language)) {
      scope.out.error('CONFIG_INVALID', `unsupported language ${language}`, at);
      continue;
    }
    if (
      !Array.isArray(clips) ||
      clips.length > FLOW_LIMITS.audioClips ||
      clips.some((id: unknown) => typeof id !== 'string' || !UUID.test(id))
    ) {
      scope.out.error(
        'CONFIG_INVALID',
        `audio must be at most ${FLOW_LIMITS.audioClips} prompt file ids`,
        at,
      );
      continue;
    }
    present += clips.length;
    for (const id of clips as string[]) scope.promptAssetIds.add(id.toLowerCase());
  }
  if (required && present === 0)
    scope.out.error('AUDIO_MISSING', 'a prompt file is required in at least one language', at);
}

/** A setting of the other channel family would be ignored at run time, so it is refused here. */
function refuseKeys(
  scope: Scope,
  config: Record<string, unknown>,
  keys: readonly string[],
  at: { nodeId: string; path: string },
): void {
  for (const key of keys)
    if (config[key] !== undefined)
      scope.out.error('CONFIG_INVALID', `${key} is not available in ${scope.family}`, {
        nodeId: at.nodeId,
        path: `${at.path}.${key}`,
      });
}

function checkVoiceCollect(
  scope: Scope,
  config: Record<string, unknown>,
  at: { nodeId: string; path: string },
): void {
  const { nodeId, path } = at;
  const range = (key: string, min: number, max: number) => {
    if (!isPositiveInteger(config[key], min, max))
      scope.out.error('CONFIG_INVALID', `${key} must be ${min}-${max}`, {
        nodeId,
        path: `${path}.${key}`,
      });
  };
  refuseKeys(scope, config, ['prompt', 'retryPrompt'], at);
  checkAudio(scope, config.audio, { nodeId, path: `${path}.audio` }, true);
  checkAudio(scope, config.retryAudio, { nodeId, path: `${path}.retryAudio` }, false);
  range('timeoutSec', FLOW_LIMITS.voiceTimeoutSecMin, FLOW_LIMITS.voiceTimeoutSecMax);
  range('maxAttempts', 1, FLOW_LIMITS.collectAttemptsMax);
  if (config.interruptible !== undefined && typeof config.interruptible !== 'boolean')
    scope.out.error('CONFIG_INVALID', 'interruptible must be boolean', at);
  if (config.mode === 'MENU') {
    if (
      !Array.isArray(config.options) ||
      config.options.length < 1 ||
      config.options.length > DTMF_KEYS.length
    ) {
      scope.out.error('CONFIG_INVALID', `options must have 1-${DTMF_KEYS.length} entries`, {
        nodeId,
        path: `${path}.options`,
      });
      return;
    }
    const ports = new Set<string>();
    const keys = new Set<string>();
    config.options.forEach((option: unknown, i: number) => {
      const optionAt = { nodeId, path: `${path}.options[${i}]` };
      if (!isRecord(option)) {
        scope.out.error('CONFIG_INVALID', 'option must be an object', optionAt);
        return;
      }
      checkCustomPortId(scope, option.portId, ports, optionAt);
      if (!(DTMF_KEYS as readonly unknown[]).includes(option.key))
        scope.out.error('CONFIG_INVALID', 'key must be 0-9, * or #', {
          nodeId,
          path: `${optionAt.path}.key`,
        });
      else if (keys.has(option.key as string))
        scope.out.error('KEY_DUPLICATE', `key ${option.key} is used twice`, {
          nodeId,
          path: `${optionAt.path}.key`,
        });
      keys.add(option.key as string);
      if (option.label !== undefined && typeof option.label !== 'string')
        scope.out.error('CONFIG_INVALID', 'label must be a string', optionAt);
      if (
        option.language !== undefined &&
        !(FLOW_LANGUAGES as readonly unknown[]).includes(option.language)
      )
        scope.out.error('CONFIG_INVALID', 'language is not supported', optionAt);
    });
    if (config.assign !== undefined)
      checkAssignTarget(scope, config.assign, 'string', { nodeId, path: `${path}.assign` });
  } else if (config.mode === 'DIGITS') {
    checkAssignTarget(scope, config.assign, 'string', { nodeId, path: `${path}.assign` });
    range('minDigits', 1, FLOW_LIMITS.digitsMax);
    range('maxDigits', 1, FLOW_LIMITS.digitsMax);
    range('interDigitSec', 1, FLOW_LIMITS.interDigitSecMax);
    if (Number(config.minDigits) > Number(config.maxDigits))
      scope.out.error('CONFIG_INVALID', 'minDigits is more than maxDigits', at);
    if (config.terminator !== undefined && !['#', '*'].includes(config.terminator as string))
      scope.out.error('CONFIG_INVALID', 'terminator must be # or *', {
        nodeId,
        path: `${path}.terminator`,
      });
    if (config.mask !== undefined && typeof config.mask !== 'boolean')
      scope.out.error('CONFIG_INVALID', 'mask must be boolean', at);
  } else {
    scope.out.error('CONFIG_INVALID', 'mode must be MENU or DIGITS', {
      nodeId,
      path: `${path}.mode`,
    });
  }
}

function checkAssignTarget(
  scope: Scope,
  key: unknown,
  expected: FlowVariableType | 'any',
  at: { nodeId: string; path: string },
): void {
  if (typeof key !== 'string') {
    scope.out.error('CONFIG_INVALID', 'variable key must be a string', at);
    return;
  }
  const declaration = scope.variables.get(key);
  if (!declaration) {
    scope.out.error('VARIABLE_UNDECLARED', `variable ${key} is not declared`, at);
    return;
  }
  if (expected !== 'any' && declaration.type !== expected)
    scope.out.error('VARIABLE_TYPE_MISMATCH', `variable ${key} must be ${expected}`, at);
}

function checkValueSource(
  scope: Scope,
  source: unknown,
  expected: FlowVariableType | 'scalar',
  at: { nodeId: string; path: string },
): source is ValueSource<FlowScalar> {
  if (!isRecord(source) || 'value' in source === 'var' in source) {
    scope.out.error('CONFIG_INVALID', 'value must be { value } or { var }', at);
    return false;
  }
  if ('var' in source) {
    const declaration =
      typeof source.var === 'string' ? scope.variables.get(source.var) : undefined;
    if (!declaration) {
      scope.out.error('VARIABLE_UNDECLARED', `variable ${String(source.var)} is not declared`, at);
      return false;
    }
    if (expected !== 'scalar' && declaration.type !== expected) {
      scope.out.error('VARIABLE_TYPE_MISMATCH', `variable ${source.var} must be ${expected}`, at);
      return false;
    }
    return true;
  }
  const type = scalarType(source.value);
  if (type === undefined || (expected !== 'scalar' && type !== expected)) {
    scope.out.error('CONFIG_INVALID', `value must be ${expected}`, at);
    return false;
  }
  return true;
}

function collectRefs(node: ExpressionNode, refs: (readonly string[])[]): void {
  switch (node.type) {
    case 'ref':
      refs.push(node.path);
      return;
    case 'and':
    case 'or':
    case 'coalesce':
      node.operands.forEach((operand) => collectRefs(operand, refs));
      return;
    case 'not':
    case 'isNull':
      collectRefs(node.operand, refs);
      return;
    case 'comparison':
      collectRefs(node.left, refs);
      collectRefs(node.right, refs);
      return;
    case 'in':
      collectRefs(node.value, refs);
      node.items.forEach((item) => collectRefs(item, refs));
      return;
    default:
      return;
  }
}

const evaluator = new DcExprEvaluator();

function checkExpression(
  scope: Scope,
  document: unknown,
  at: { nodeId: string; path: string },
): void {
  if (!isRecord(document)) {
    scope.out.error('EXPRESSION_INVALID', 'expression must be a DC_EXPR document', at);
    return;
  }
  const result = evaluator.evaluate({
    document: document as unknown as ExpressionDocument,
    context: {},
    expectedType: 'boolean',
  });
  if (result.status === 'ERROR' && STRUCTURAL_EXPRESSION_ERRORS.has(result.code)) {
    scope.out.error('EXPRESSION_INVALID', `expression is invalid (${result.code})`, at);
    return;
  }
  const refs: (readonly string[])[] = [];
  collectRefs((document as unknown as ExpressionDocument).expression, refs);
  for (const path of refs) {
    const [root, key] = path;
    if (root === 'vars' && (path.length !== 2 || !scope.variables.has(key ?? '')))
      scope.out.error('VARIABLE_UNDECLARED', `variable ${key} is not declared`, at);
    if (
      root === 'interaction' &&
      (path.length !== 2 || !FLOW_SYSTEM_KEYS[scope.family].includes(key ?? ''))
    )
      scope.out.error('SYSTEM_KEY_UNKNOWN', `interaction.${key} is not available`, at);
    if (root === 'contact')
      scope.out.error('SYSTEM_KEY_UNKNOWN', 'contact values are not available yet', at);
  }
}

function checkCustomPortId(
  scope: Scope,
  portId: unknown,
  seen: Set<string>,
  at: { nodeId: string; path: string },
): void {
  if (typeof portId !== 'string' || !ID.test(portId) || RESERVED_PORT_IDS.includes(portId)) {
    scope.out.error('PORT_ID_INVALID', `port id ${String(portId)} is invalid or reserved`, at);
    return;
  }
  if (seen.has(portId)) scope.out.error('PORT_ID_DUPLICATE', `port ${portId} is duplicated`, at);
  seen.add(portId);
}

function checkInputs(scope: Scope, value: unknown, at: { nodeId: string; path: string }): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > FLOW_LIMITS.exchangeFields) {
    scope.out.error('CONFIG_INVALID', `at most ${FLOW_LIMITS.exchangeFields} values`, at);
    return;
  }
  const names = new Set<string>();
  value.forEach((item: unknown, i: number) => {
    const itemAt = { nodeId: at.nodeId, path: `${at.path}[${i}]` };
    if (!isRecord(item) || typeof item.name !== 'string' || !EXCHANGE_NAME.test(item.name)) {
      scope.out.error('CONFIG_INVALID', 'name must be 1-40 letters, digits or _', itemAt);
      return;
    }
    if (names.has(item.name))
      scope.out.error('CONFIG_INVALID', `name ${item.name} is used twice`, itemAt);
    names.add(item.name);
    if (item.allowSensitive !== undefined && typeof item.allowSensitive !== 'boolean')
      scope.out.error('CONFIG_INVALID', 'allowSensitive must be boolean', itemAt);
    checkAssignTarget(scope, item.var, 'any', itemAt);
    const declaration = typeof item.var === 'string' ? scope.variables.get(item.var) : undefined;
    if (declaration?.sensitive && item.allowSensitive !== true)
      scope.out.error(
        'SENSITIVE_NOT_ALLOWED',
        `variable ${declaration.key} is sensitive; allow it explicitly to send it out`,
        itemAt,
      );
  });
}

function checkKind(value: unknown, out: Collector): 'FLOW' | 'SUBFLOW' {
  if (value === undefined || value === 'FLOW') return 'FLOW';
  if (value === 'SUBFLOW') return 'SUBFLOW';
  out.error('DOCUMENT_INVALID', 'kind must be FLOW or SUBFLOW', { path: 'kind' });
  return 'FLOW';
}

/** #1372 6e the contract names declared variables, each once; its types come from the declarations */
function checkContract(scope: Scope, value: unknown): CompiledSubflowContract {
  const inputs: CompiledSubflowContract['inputs'][number][] = [];
  const outputs: CompiledSubflowContract['outputs'][number][] = [];
  if (!isRecord(value)) {
    scope.out.error('DOCUMENT_INVALID', 'a subflow needs a contract { inputs, outputs }', {
      path: 'contract',
    });
    return { inputs, outputs };
  }
  const contract = value as Partial<Record<keyof FlowSubflowContract, unknown>>;
  for (const side of ['inputs', 'outputs'] as const) {
    const list = contract[side];
    const path = `contract.${side}`;
    if (!Array.isArray(list) || list.length > FLOW_LIMITS.exchangeFields) {
      scope.out.error(
        'DOCUMENT_INVALID',
        `${side} must be a list of at most ${FLOW_LIMITS.exchangeFields}`,
        {
          path,
        },
      );
      continue;
    }
    const seen = new Set<string>();
    list.forEach((item: unknown, i: number) => {
      const at = { path: `${path}[${i}]` };
      const key = isRecord(item) ? item.key : undefined;
      const declaration = typeof key === 'string' ? scope.variables.get(key) : undefined;
      if (!declaration) {
        scope.out.error('VARIABLE_UNDECLARED', `variable ${String(key)} is not declared`, at);
        return;
      }
      if (seen.has(declaration.key)) {
        scope.out.error('KEY_DUPLICATE', `variable ${declaration.key} is listed twice`, at);
        return;
      }
      seen.add(declaration.key);
      const sensitive = declaration.sensitive === true;
      if (side === 'outputs') {
        outputs.push({ key: declaration.key, type: declaration.type, sensitive });
        return;
      }
      const required = (item as Record<string, unknown>).required;
      if (required !== undefined && typeof required !== 'boolean')
        scope.out.error('DOCUMENT_INVALID', 'required must be boolean', at);
      inputs.push({
        key: declaration.key,
        type: declaration.type,
        required: required === true,
        sensitive,
      });
    });
  }
  return { inputs, outputs };
}

/**
 * #1372 6e the shape of a SUBFLOW call and this flow's side of it. Whether the keys match the subflow's contract is
 * known only once the subflow is loaded: `linkSubflows` checks it
 */
function checkSubflowCall(
  scope: Scope,
  config: Record<string, unknown>,
  at: { nodeId: string; path: string },
): void {
  if (typeof config.flowId !== 'string' || !UUID.test(config.flowId))
    scope.out.error('CONFIG_INVALID', 'flowId must be a uuid', {
      ...at,
      path: `${at.path}.flowId`,
    });
  else scope.subflowIds.add(config.flowId.toLowerCase());
  for (const side of ['inputs', 'outputs'] as const) {
    const list = config[side];
    const path = `${at.path}.${side}`;
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > FLOW_LIMITS.exchangeFields) {
      scope.out.error('CONFIG_INVALID', `at most ${FLOW_LIMITS.exchangeFields} values`, {
        nodeId: at.nodeId,
        path,
      });
      continue;
    }
    const keys = new Set<string>();
    const targets = new Set<string>();
    list.forEach((item: unknown, i: number) => {
      const itemAt = { nodeId: at.nodeId, path: `${path}[${i}]` };
      if (!isRecord(item) || typeof item.key !== 'string' || !VARIABLE_KEY.test(item.key)) {
        scope.out.error('CONFIG_INVALID', 'key must name a variable of the subflow', itemAt);
        return;
      }
      if (keys.has(item.key))
        scope.out.error('KEY_DUPLICATE', `key ${item.key} is used twice`, itemAt);
      keys.add(item.key);
      if (side === 'inputs') {
        checkValueSource(scope, item.source, 'scalar', {
          ...itemAt,
          path: `${itemAt.path}.source`,
        });
        return;
      }
      checkAssignTarget(scope, item.var, 'any', { ...itemAt, path: `${itemAt.path}.var` });
      if (typeof item.var === 'string') {
        if (targets.has(item.var))
          scope.out.error('KEY_DUPLICATE', `variable ${item.var} is set twice`, itemAt);
        targets.add(item.var);
      }
    });
  }
}

function checkTargets(
  scope: Scope,
  value: unknown,
  key: 'name' | 'path',
  at: { nodeId: string; path: string },
): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > FLOW_LIMITS.exchangeFields) {
    scope.out.error('CONFIG_INVALID', `at most ${FLOW_LIMITS.exchangeFields} values`, at);
    return;
  }
  const targets = new Set<string>();
  value.forEach((item: unknown, i: number) => {
    const itemAt = { nodeId: at.nodeId, path: `${at.path}[${i}]` };
    const source = isRecord(item) ? item[key] : undefined;
    const valid =
      typeof source === 'string' &&
      (key === 'name'
        ? EXCHANGE_NAME.test(source)
        : source.length <= FLOW_LIMITS.apiResultPathLength && RESULT_PATH.test(source));
    if (!valid) {
      scope.out.error('CONFIG_INVALID', `${key} is invalid`, itemAt);
      return;
    }
    const target = (item as Record<string, unknown>).var;
    checkAssignTarget(scope, target, 'any', itemAt);
    if (typeof target === 'string') {
      if (targets.has(target))
        scope.out.error('CONFIG_INVALID', `variable ${target} is set twice`, itemAt);
      targets.add(target);
    }
  });
}

function checkRange(
  scope: Scope,
  config: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  at: { nodeId: string; path: string },
): void {
  if (!isPositiveInteger(config[key], min, max))
    scope.out.error('CONFIG_INVALID', `${key} must be ${min}-${max}`, {
      nodeId: at.nodeId,
      path: `${at.path}.${key}`,
    });
}

function checkStepNode(scope: Scope, node: Record<string, unknown>, index: number): void {
  const nodeId = node.nodeId as string;
  const path = `nodes[${index}].config`;
  const at = { nodeId, path };
  const config = node.config;
  if (!isRecord(config)) {
    scope.out.error('CONFIG_INVALID', 'config must be an object', at);
    return;
  }
  switch (node.type) {
    case 'PLAY':
      if (scope.family === 'VOICE') {
        refuseKeys(scope, config, ['text'], at);
        checkAudio(scope, config.audio, { nodeId, path: `${path}.audio` }, true);
        if (config.interruptible !== undefined && typeof config.interruptible !== 'boolean')
          scope.out.error('CONFIG_INVALID', 'interruptible must be boolean', at);
        break;
      }
      refuseKeys(scope, config, ['audio'], at);
      checkText(scope, config.text, { nodeId, path: `${path}.text` }, true);
      break;
    case 'COLLECT': {
      if (scope.family === 'VOICE') {
        checkVoiceCollect(scope, config, at);
        break;
      }
      checkText(scope, config.prompt, { nodeId, path: `${path}.prompt` }, true);
      checkText(scope, config.retryPrompt, { nodeId, path: `${path}.retryPrompt` }, false);
      if (
        !isPositiveInteger(
          config.timeoutSec,
          FLOW_LIMITS.collectTimeoutSecMin,
          FLOW_LIMITS.collectTimeoutSecMax,
        )
      )
        scope.out.error(
          'CONFIG_INVALID',
          `timeoutSec must be ${FLOW_LIMITS.collectTimeoutSecMin}-${FLOW_LIMITS.collectTimeoutSecMax}`,
          { nodeId, path: `${path}.timeoutSec` },
        );
      if (!isPositiveInteger(config.maxAttempts, 1, FLOW_LIMITS.collectAttemptsMax))
        scope.out.error(
          'CONFIG_INVALID',
          `maxAttempts must be 1-${FLOW_LIMITS.collectAttemptsMax}`,
          {
            nodeId,
            path: `${path}.maxAttempts`,
          },
        );
      if (config.mode === 'QUICK_REPLY') {
        if (
          !Array.isArray(config.options) ||
          config.options.length < 1 ||
          config.options.length > FLOW_LIMITS.quickReplyOptions
        ) {
          scope.out.error(
            'CONFIG_INVALID',
            `options must have 1-${FLOW_LIMITS.quickReplyOptions} entries`,
            { nodeId, path: `${path}.options` },
          );
          break;
        }
        const seen = new Set<string>();
        config.options.forEach((option: unknown, i: number) => {
          const optionAt = { nodeId, path: `${path}.options[${i}]` };
          if (!isRecord(option)) {
            scope.out.error('CONFIG_INVALID', 'option must be an object', optionAt);
            return;
          }
          checkCustomPortId(scope, option.portId, seen, optionAt);
          if (checkText(scope, option.label, { nodeId, path: `${optionAt.path}.label` }, true)) {
            for (const label of Object.values(option.label as LocalizedText))
              if (label && label.length > FLOW_LIMITS.quickReplyLabelLength)
                scope.out.error(
                  'TEXT_TOO_LONG',
                  `quick reply label is longer than ${FLOW_LIMITS.quickReplyLabelLength}`,
                  { nodeId, path: `${optionAt.path}.label` },
                );
          }
          if (
            option.synonyms !== undefined &&
            (!Array.isArray(option.synonyms) ||
              option.synonyms.some((s: unknown) => typeof s !== 'string' || !s.trim()))
          )
            scope.out.error('CONFIG_INVALID', 'synonyms must be non-empty strings', optionAt);
        });
        if (config.assign !== undefined)
          checkAssignTarget(scope, config.assign, 'string', { nodeId, path: `${path}.assign` });
      } else if (config.mode === 'TEXT') {
        checkAssignTarget(scope, config.assign, 'string', { nodeId, path: `${path}.assign` });
        const min = config.minLength ?? 1;
        const max = config.maxLength ?? FLOW_LIMITS.textLength;
        if (
          !isPositiveInteger(min, 1, FLOW_LIMITS.textLength) ||
          !isPositiveInteger(max, 1, FLOW_LIMITS.textLength) ||
          (min as number) > (max as number)
        )
          scope.out.error('CONFIG_INVALID', 'minLength/maxLength are invalid', at);
        if (config.mask !== undefined && typeof config.mask !== 'boolean')
          scope.out.error('CONFIG_INVALID', 'mask must be boolean', at);
      } else {
        scope.out.error('CONFIG_INVALID', 'mode must be QUICK_REPLY or TEXT', {
          nodeId,
          path: `${path}.mode`,
        });
      }
      break;
    }
    case 'CONDITION':
      if (config.kind === 'BUSINESS_HOURS') {
        if (typeof config.scheduleId !== 'string' || !UUID.test(config.scheduleId))
          scope.out.error('CONFIG_INVALID', 'scheduleId must be a uuid', {
            nodeId,
            path: `${path}.scheduleId`,
          });
        else scope.businessHoursIds.add(config.scheduleId.toLowerCase());
      } else if (config.kind === 'EXPRESSION') {
        if (!Array.isArray(config.branches) || config.branches.length < 1) {
          scope.out.error('CONFIG_INVALID', 'branches must not be empty', {
            nodeId,
            path: `${path}.branches`,
          });
          break;
        }
        const seen = new Set<string>();
        config.branches.forEach((branch: unknown, i: number) => {
          const branchAt = { nodeId, path: `${path}.branches[${i}]` };
          if (!isRecord(branch)) {
            scope.out.error('CONFIG_INVALID', 'branch must be an object', branchAt);
            return;
          }
          checkCustomPortId(scope, branch.portId, seen, branchAt);
          checkExpression(scope, branch.expression, {
            nodeId,
            path: `${branchAt.path}.expression`,
          });
        });
      } else if (config.kind === 'QUEUE_STATUS') {
        if (typeof config.queueId !== 'string' || !UUID.test(config.queueId))
          scope.out.error('CONFIG_INVALID', 'queueId must be a uuid', {
            nodeId,
            path: `${path}.queueId`,
          });
        else scope.queueIds.add(config.queueId.toLowerCase());
        if (!['AVAILABLE_AGENTS', 'WAITING', 'OLDEST_WAIT_SEC'].includes(config.metric as string))
          scope.out.error('CONFIG_INVALID', 'metric is invalid', {
            nodeId,
            path: `${path}.metric`,
          });
        if (!['gt', 'gte', 'lt', 'lte', 'eq'].includes(config.operator as string))
          scope.out.error('CONFIG_INVALID', 'operator is invalid', {
            nodeId,
            path: `${path}.operator`,
          });
        if (!isPositiveInteger(config.value, 0, 1_000_000))
          scope.out.error('CONFIG_INVALID', 'value must be a non-negative integer', {
            nodeId,
            path: `${path}.value`,
          });
      } else {
        scope.out.error('CONFIG_INVALID', 'kind is invalid', { nodeId, path: `${path}.kind` });
      }
      break;
    case 'SETVAR':
      if (!Array.isArray(config.assignments) || config.assignments.length < 1) {
        scope.out.error('CONFIG_INVALID', 'assignments must not be empty', {
          nodeId,
          path: `${path}.assignments`,
        });
        break;
      }
      config.assignments.forEach((assignment: unknown, i: number) => {
        const assignmentAt = { nodeId, path: `${path}.assignments[${i}]` };
        if (!isRecord(assignment)) {
          scope.out.error('CONFIG_INVALID', 'assignment must be an object', assignmentAt);
          return;
        }
        checkAssignTarget(scope, assignment.var, 'any', assignmentAt);
        const target =
          typeof assignment.var === 'string' ? scope.variables.get(assignment.var) : undefined;
        if (target) checkValueSource(scope, assignment.value, target.type, assignmentAt);
        const source = isRecord(assignment.value) ? assignment.value.var : undefined;
        if (
          target &&
          !target.sensitive &&
          typeof source === 'string' &&
          scope.variables.get(source)?.sensitive
        )
          scope.out.warning(
            'SENSITIVE_COPIED',
            `sensitive variable ${source} is copied into ${target.key}, which is not sensitive`,
            assignmentAt,
          );
      });
      break;
    case 'QUEUE': {
      if (checkValueSource(scope, config.queue, 'string', { nodeId, path: `${path}.queue` })) {
        const queue = config.queue as ValueSource<string>;
        if ('value' in queue) {
          if (!UUID.test(queue.value))
            scope.out.error('CONFIG_INVALID', 'queue must be a uuid', {
              nodeId,
              path: `${path}.queue`,
            });
          else scope.queueIds.add(queue.value.toLowerCase());
        }
      }
      if (config.fallbackQueueId !== undefined) {
        if (typeof config.fallbackQueueId !== 'string' || !UUID.test(config.fallbackQueueId))
          scope.out.error('CONFIG_INVALID', 'fallbackQueueId must be a uuid', {
            nodeId,
            path: `${path}.fallbackQueueId`,
          });
        else scope.queueIds.add(config.fallbackQueueId.toLowerCase());
      }
      if (config.priority !== undefined) {
        if (
          checkValueSource(scope, config.priority, 'number', {
            nodeId,
            path: `${path}.priority`,
          }) &&
          'value' in (config.priority as object) &&
          !isPositiveInteger((config.priority as { value: number }).value, 0, 100)
        )
          scope.out.error('CONFIG_INVALID', 'priority must be 0-100', {
            nodeId,
            path: `${path}.priority`,
          });
      }
      if (scope.family !== 'VOICE') {
        refuseKeys(scope, config, ['waiting'], at);
        break;
      }
      const waitingAt = { nodeId, path: `${path}.waiting` };
      if (
        !isRecord(config.waiting) ||
        !isPositiveInteger(
          config.waiting.maxWaitSec,
          FLOW_LIMITS.queueWaitSecMin,
          FLOW_LIMITS.queueWaitSecMax,
        )
      ) {
        scope.out.error(
          'CONFIG_INVALID',
          `waiting.maxWaitSec must be ${FLOW_LIMITS.queueWaitSecMin}-${FLOW_LIMITS.queueWaitSecMax}`,
          { nodeId, path: `${waitingAt.path}.maxWaitSec` },
        );
        break;
      }
      for (const key of ['audio', 'timeoutAudio'] as const)
        checkAudio(scope, config.waiting[key], { nodeId, path: `${waitingAt.path}.${key}` }, false);
      break;
    }
    case 'BOT': {
      if (typeof config.participantId !== 'string' || !UUID.test(config.participantId))
        scope.out.error('CONFIG_INVALID', 'participantId must be a uuid', {
          nodeId,
          path: `${path}.participantId`,
        });
      else scope.participantIds.add(config.participantId.toLowerCase());
      checkInputs(scope, config.inputs, { nodeId, path: `${path}.inputs` });
      checkTargets(scope, config.outputs, 'name', { nodeId, path: `${path}.outputs` });
      checkRange(
        scope,
        config,
        'turnTimeoutSec',
        FLOW_LIMITS.botTurnSecMin,
        FLOW_LIMITS.botTurnSecMax,
        at,
      );
      // a voice bot holds the line for the whole session: no turns, no wait for the caller to type
      const voice = scope.family === 'VOICE';
      if (voice) refuseKeys(scope, config, ['idleTimeoutSec', 'maxTurns'], at);
      else {
        checkRange(
          scope,
          config,
          'idleTimeoutSec',
          FLOW_LIMITS.botIdleSecMin,
          FLOW_LIMITS.botIdleSecMax,
          at,
        );
        checkRange(scope, config, 'maxTurns', 1, FLOW_LIMITS.botTurnsMax, at);
      }
      checkRange(
        scope,
        config,
        'sessionTimeoutSec',
        FLOW_LIMITS.botSessionSecMin,
        voice ? FLOW_LIMITS.botVoiceSessionSecMax : FLOW_LIMITS.botSessionSecMax,
        at,
      );
      break;
    }
    case 'API': {
      if (typeof config.connectionId !== 'string' || !UUID.test(config.connectionId))
        scope.out.error('CONFIG_INVALID', 'connectionId must be a uuid', {
          nodeId,
          path: `${path}.connectionId`,
        });
      else scope.connectionIds.add(config.connectionId.toLowerCase());
      if (config.method !== 'GET' && config.method !== 'POST')
        scope.out.error('CONFIG_INVALID', 'method must be GET or POST', {
          nodeId,
          path: `${path}.method`,
        });
      if (config.path !== undefined) {
        const pathAt = { nodeId, path: `${path}.path` };
        if (
          typeof config.path !== 'string' ||
          config.path.length > FLOW_LIMITS.apiPathLength ||
          !config.path.startsWith('/') ||
          /[\s#\\]|\.\.|\/\/|%2e|%2f|%5c/i.test(config.path.replace(/\{\{[^}]*\}\}/g, 'x'))
        )
          scope.out.error(
            'CONFIG_INVALID',
            'path must start with / and have no spaces, fragment, .., //, or encoded dot or slash',
            pathAt,
          );
        else
          for (const ref of placeholders(config.path)) {
            if (ref.scope === 'vars' && !scope.variables.has(ref.key))
              scope.out.error('VARIABLE_UNDECLARED', `variable ${ref.key} is not declared`, pathAt);
            if (ref.scope === 'vars' && scope.variables.get(ref.key)?.sensitive)
              scope.out.error(
                'SENSITIVE_NOT_ALLOWED',
                `variable ${ref.key} is sensitive and cannot be part of a URL`,
                pathAt,
              );
            if (ref.scope === 'system' && !FLOW_SYSTEM_KEYS[scope.family].includes(ref.key))
              scope.out.error('SYSTEM_KEY_UNKNOWN', `system.${ref.key} is not available`, pathAt);
            // a URL ends up in access logs along the way
            if (ref.scope === 'system' && ref.key === 'customerName')
              scope.out.error(
                'SENSITIVE_NOT_ALLOWED',
                'the customer name cannot be part of a URL; send it in the body',
                pathAt,
              );
          }
      }
      if (config.method === 'GET' && config.body !== undefined)
        scope.out.error('CONFIG_INVALID', 'a GET request has no body', {
          nodeId,
          path: `${path}.body`,
        });
      checkInputs(scope, config.body, { nodeId, path: `${path}.body` });
      checkTargets(scope, config.results, 'path', { nodeId, path: `${path}.results` });
      checkRange(
        scope,
        config,
        'timeoutMs',
        FLOW_LIMITS.apiTimeoutMsMin,
        FLOW_LIMITS.apiTimeoutMsMax,
        at,
      );
      checkRange(scope, config, 'retries', 0, FLOW_LIMITS.apiRetriesMax, at);
      break;
    }
    case 'SUBFLOW':
      checkSubflowCall(scope, config, at);
      break;
    case 'SURVEY': {
      scope.surveys = true;
      if (config.kind !== 'CSAT')
        scope.out.error('CONFIG_INVALID', 'kind must be CSAT', { nodeId, path: `${path}.kind` });
      if (scope.family === 'VOICE') {
        refuseKeys(scope, config, ['prompt', 'retryPrompt'], at);
        checkAudio(scope, config.audio, { nodeId, path: `${path}.audio` }, true);
        checkAudio(scope, config.retryAudio, { nodeId, path: `${path}.retryAudio` }, false);
        checkRange(
          scope,
          config,
          'timeoutSec',
          FLOW_LIMITS.voiceTimeoutSecMin,
          FLOW_LIMITS.voiceTimeoutSecMax,
          at,
        );
      } else {
        refuseKeys(scope, config, ['audio', 'retryAudio'], at);
        checkText(scope, config.prompt, { nodeId, path: `${path}.prompt` }, true);
        checkText(scope, config.retryPrompt, { nodeId, path: `${path}.retryPrompt` }, false);
        checkRange(
          scope,
          config,
          'timeoutSec',
          FLOW_LIMITS.collectTimeoutSecMin,
          FLOW_LIMITS.collectTimeoutSecMax,
          at,
        );
      }
      checkRange(scope, config, 'maxAttempts', 1, FLOW_LIMITS.collectAttemptsMax, at);
      checkRange(scope, config, 'samplePercent', 1, 100, at);
      checkRange(scope, config, 'suppressDays', 0, FLOW_LIMITS.surveySuppressDaysMax, at);
      if (config.assign !== undefined)
        checkAssignTarget(scope, config.assign, 'number', { nodeId, path: `${path}.assign` });
      break;
    }
    case 'LOOKUP': {
      // whether the table has the columns and their types fit is checked by the host, which knows the table
      if (typeof config.tableId !== 'string' || !UUID.test(config.tableId))
        scope.out.error('CONFIG_INVALID', 'tableId must be a uuid', {
          nodeId,
          path: `${path}.tableId`,
        });
      else scope.dataTableIds.add(config.tableId.toLowerCase());
      checkValueSource(scope, config.key, 'scalar', { nodeId, path: `${path}.key` });
      if (config.assign === undefined) break;
      if (!Array.isArray(config.assign) || config.assign.length > FLOW_LIMITS.dataTableColumns) {
        scope.out.error(
          'CONFIG_INVALID',
          `assign must be a list of at most ${FLOW_LIMITS.dataTableColumns} columns`,
          { nodeId, path: `${path}.assign` },
        );
        break;
      }
      const columns = new Set<string>();
      const targets = new Set<string>();
      config.assign.forEach((item: unknown, i: number) => {
        const itemAt = { nodeId, path: `${path}.assign[${i}]` };
        const column = isRecord(item) ? item.column : undefined;
        if (typeof column !== 'string' || !VARIABLE_KEY.test(column)) {
          scope.out.error('CONFIG_INVALID', 'column must be a column key', itemAt);
          return;
        }
        if (columns.has(column))
          scope.out.error('CONFIG_INVALID', `${column} is read twice`, itemAt);
        columns.add(column);
        const target = (item as Record<string, unknown>).var;
        checkAssignTarget(scope, target, 'any', itemAt);
        if (typeof target === 'string') {
          if (targets.has(target))
            scope.out.error('CONFIG_INVALID', `variable ${target} is set twice`, itemAt);
          targets.add(target);
        }
      });
      break;
    }
    case 'TRANSFER': {
      checkAudio(scope, config.audio, { nodeId, path: `${path}.audio` }, false);
      if (typeof config.number !== 'string' || !TRANSFER_NUMBER.test(config.number))
        scope.out.error(
          'CONFIG_INVALID',
          'number must be a Thai number starting with 0 or an international number starting with +',
          { nodeId, path: `${path}.number` },
        );
      if (
        !isPositiveInteger(
          config.ringSec,
          FLOW_LIMITS.transferRingSecMin,
          FLOW_LIMITS.transferRingSecMax,
        )
      )
        scope.out.error(
          'CONFIG_INVALID',
          `ringSec must be ${FLOW_LIMITS.transferRingSecMin}-${FLOW_LIMITS.transferRingSecMax}`,
          { nodeId, path: `${path}.ringSec` },
        );
      break;
    }
    case 'VOICEMAIL': {
      checkAudio(scope, config.audio, { nodeId, path: `${path}.audio` }, false);
      if (
        !isPositiveInteger(config.maxSec, FLOW_LIMITS.voicemailSecMin, FLOW_LIMITS.voicemailSecMax)
      )
        scope.out.error(
          'CONFIG_INVALID',
          `maxSec must be ${FLOW_LIMITS.voicemailSecMin}-${FLOW_LIMITS.voicemailSecMax}`,
          { nodeId, path: `${path}.maxSec` },
        );
      if (typeof config.queueId !== 'string' || !UUID.test(config.queueId))
        scope.out.error('CONFIG_INVALID', 'queueId must be a uuid', {
          nodeId,
          path: `${path}.queueId`,
        });
      else scope.queueIds.add(config.queueId.toLowerCase());
      break;
    }
    case 'CALLBACK': {
      if (typeof config.queueId !== 'string' || !UUID.test(config.queueId))
        scope.out.error('CONFIG_INVALID', 'queueId must be a uuid', {
          nodeId,
          path: `${path}.queueId`,
        });
      else scope.queueIds.add(config.queueId.toLowerCase());
      break;
    }
    case 'IDENTIFY': {
      scope.identifies = true;
      if (config.assign === undefined) break;
      if (!Array.isArray(config.assign) || config.assign.length > CUSTOMER_FIELDS.length) {
        scope.out.error('CONFIG_INVALID', 'assign must be a list of customer fields', {
          nodeId,
          path: `${path}.assign`,
        });
        break;
      }
      const fields = new Set<string>();
      const targets = new Set<string>();
      config.assign.forEach((item: unknown, i: number) => {
        const itemAt = { nodeId, path: `${path}.assign[${i}]` };
        const field = isRecord(item) ? item.field : undefined;
        if (typeof field !== 'string' || !(CUSTOMER_FIELDS as readonly string[]).includes(field)) {
          scope.out.error('CONFIG_INVALID', 'field must be name, company or vip', itemAt);
          return;
        }
        if (fields.has(field)) scope.out.error('CONFIG_INVALID', `${field} is set twice`, itemAt);
        fields.add(field);
        const target = (item as Record<string, unknown>).var;
        checkAssignTarget(scope, target, CUSTOMER_FIELD_TYPES[field as CustomerField], itemAt);
        if (
          typeof target === 'string' &&
          field !== 'vip' &&
          scope.variables.get(target)?.reportable
        )
          scope.out.warning(
            'CUSTOMER_DATA_REPORTED',
            `the customer's ${field} is kept in ${target}, which reports count by`,
            itemAt,
          );
        if (typeof target === 'string') {
          if (targets.has(target))
            scope.out.error('CONFIG_INVALID', `variable ${target} is set twice`, itemAt);
          targets.add(target);
        }
      });
      break;
    }
    case 'END':
      if (scope.family === 'VOICE') {
        refuseKeys(scope, config, ['text'], at);
        checkAudio(scope, config.audio, { nodeId, path: `${path}.audio` }, false);
        break;
      }
      refuseKeys(scope, config, ['audio'], at);
      checkText(scope, config.text, { nodeId, path: `${path}.text` }, false);
      break;
  }
}

function checkVariables(raw: unknown, out: Collector): Map<string, FlowVariableDeclaration> {
  const variables = new Map<string, FlowVariableDeclaration>();
  if (!Array.isArray(raw)) {
    out.error('DOCUMENT_INVALID', 'variables must be an array', { path: 'variables' });
    return variables;
  }
  if (raw.length > FLOW_LIMITS.variables)
    out.error('TOO_MANY_VARIABLES', `at most ${FLOW_LIMITS.variables} variables`, {
      path: 'variables',
    });
  raw.forEach((value: unknown, index: number) => {
    const path = `variables[${index}]`;
    if (!isRecord(value) || typeof value.key !== 'string' || !VARIABLE_KEY.test(value.key)) {
      out.error('VARIABLE_INVALID', 'variable key must be camelCase, 1-40 characters', { path });
      return;
    }
    if (!VARIABLE_TYPES.includes(value.type as FlowVariableType)) {
      out.error('VARIABLE_INVALID', 'variable type must be string, number or boolean', { path });
      return;
    }
    for (const flag of ['showToAgent', 'reportable', 'sensitive'] as const)
      if (value[flag] !== undefined && typeof value[flag] !== 'boolean')
        out.error('VARIABLE_INVALID', `${flag} must be boolean`, { path });
    if (value.label !== undefined && typeof value.label !== 'string')
      out.error('VARIABLE_INVALID', 'label must be a string', { path });
    if (value.defaultValue !== undefined && value.defaultValue !== null) {
      if (scalarType(value.defaultValue) !== value.type)
        out.error('VARIABLE_TYPE_MISMATCH', 'defaultValue does not match type', { path });
    }
    if (value.sensitive === true && value.showToAgent === true)
      out.error('VARIABLE_INVALID', 'a sensitive variable cannot be shown to the agent', { path });
    if (variables.has(value.key)) {
      out.error('VARIABLE_DUPLICATE', `variable ${value.key} is declared twice`, { path });
      return;
    }
    variables.set(value.key, value as unknown as FlowVariableDeclaration);
  });
  return variables;
}

/** Finds a cycle that never passes through a node that waits for the customer. */
function findCycleWithoutWait(
  nodes: Map<string, FlowNode>,
  next: Map<string, Record<string, string>>,
): string | undefined {
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): string | undefined => {
    const current = state.get(id);
    if (current === 'visiting') return id;
    if (current === 'done') return undefined;
    state.set(id, 'visiting');
    const node = nodes.get(id);
    // a BOT node waits for the participant and the customer, like COLLECT
    if (node && node.type !== 'COLLECT' && node.type !== 'BOT') {
      for (const target of Object.values(next.get(id) ?? {})) {
        const found = visit(target);
        if (found) return found;
      }
    }
    state.set(id, 'done');
    return undefined;
  };
  for (const id of nodes.keys()) {
    const found = visit(id);
    if (found) return found;
  }
  return undefined;
}

export function compileFlow(input: unknown): CompileFlowResult {
  const out = new Collector();
  let size: number;
  try {
    size = utf8Length(JSON.stringify(input) ?? '');
  } catch {
    out.error('DOCUMENT_INVALID', 'document is not JSON serializable');
    return { ok: false, diagnostics: out.diagnostics };
  }
  if (size > FLOW_LIMITS.documentBytes) {
    out.error('DOCUMENT_TOO_LARGE', `document is larger than ${FLOW_LIMITS.documentBytes} bytes`);
    return { ok: false, diagnostics: out.diagnostics };
  }
  if (!isRecord(input) || input.schemaVersion !== FLOW_SCHEMA_VERSION) {
    out.error('DOCUMENT_INVALID', `schemaVersion must be ${FLOW_SCHEMA_VERSION}`, {
      path: 'schemaVersion',
    });
    return { ok: false, diagnostics: out.diagnostics };
  }
  if (!(FLOW_FAMILIES as readonly unknown[]).includes(input.family)) {
    out.error('DOCUMENT_INVALID', 'family must be CHAT or VOICE', { path: 'family' });
    return { ok: false, diagnostics: out.diagnostics };
  }
  const family = input.family as FlowFamily;

  const scope: Scope = {
    family,
    variables: checkVariables(input.variables, out),
    queueIds: new Set(),
    businessHoursIds: new Set(),
    promptAssetIds: new Set(),
    participantIds: new Set(),
    connectionIds: new Set(),
    subflowIds: new Set(),
    dataTableIds: new Set(),
    identifies: false,
    surveys: false,
    out,
  };
  const kind = checkKind(input.kind, out);
  const contract = kind === 'SUBFLOW' ? checkContract(scope, input.contract) : undefined;
  if (kind !== 'SUBFLOW' && input.contract !== undefined)
    out.error('DOCUMENT_INVALID', 'only a subflow has a contract', { path: 'contract' });

  const nodes = new Map<string, FlowNode>();
  const trigger = input.trigger;
  if (
    !isRecord(trigger) ||
    trigger.type !== 'TRIGGER' ||
    typeof trigger.nodeId !== 'string' ||
    !ID.test(trigger.nodeId)
  ) {
    out.error('DOCUMENT_INVALID', 'trigger must be { nodeId, type: TRIGGER }', { path: 'trigger' });
    return { ok: false, diagnostics: out.diagnostics };
  }
  nodes.set(trigger.nodeId, {
    nodeId: trigger.nodeId,
    type: 'TRIGGER',
    ...(typeof trigger.label === 'string' ? { label: trigger.label } : {}),
  });

  if (!Array.isArray(input.nodes)) {
    out.error('DOCUMENT_INVALID', 'nodes must be an array', { path: 'nodes' });
    return { ok: false, diagnostics: out.diagnostics };
  }
  if (input.nodes.length > FLOW_LIMITS.nodes)
    out.error('TOO_MANY_NODES', `at most ${FLOW_LIMITS.nodes} nodes`, { path: 'nodes' });

  const allowed = FLOW_NODE_TYPES_BY_FAMILY[family] as readonly string[];
  input.nodes.forEach((raw: unknown, index: number) => {
    const path = `nodes[${index}]`;
    if (!isRecord(raw) || typeof raw.nodeId !== 'string' || !ID.test(raw.nodeId)) {
      out.error('NODE_ID_INVALID', 'nodeId must be 1-64 letters, digits, _ or -', { path });
      return;
    }
    const nodeId = raw.nodeId;
    if (nodes.has(nodeId)) {
      out.error('NODE_ID_DUPLICATE', `node ${nodeId} is duplicated`, { nodeId, path });
      return;
    }
    if (!(FLOW_STEP_NODE_TYPES as readonly string[]).includes(raw.type as string)) {
      out.error('NODE_TYPE_UNKNOWN', `node type ${String(raw.type)} is unknown`, { nodeId, path });
      return;
    }
    if (!allowed.includes(raw.type as string))
      out.error('NODE_TYPE_NOT_IN_FAMILY', `${String(raw.type)} is not available in ${family}`, {
        nodeId,
        path,
      });
    if (raw.label !== undefined && typeof raw.label !== 'string')
      out.error('CONFIG_INVALID', 'label must be a string', { nodeId, path });
    checkStepNode(scope, raw, index);
    nodes.set(nodeId, raw as unknown as FlowStepNode);
  });

  // ports and edges
  const next = new Map<string, Record<string, string>>();
  for (const id of nodes.keys()) next.set(id, {});
  if (!Array.isArray(input.edges)) {
    out.error('DOCUMENT_INVALID', 'edges must be an array', { path: 'edges' });
    return { ok: false, diagnostics: out.diagnostics };
  }
  const portsOf = new Map<string, readonly string[]>();
  for (const [id, node] of nodes) {
    try {
      portsOf.set(id, outputPorts(node));
    } catch {
      portsOf.set(id, []);
    }
  }
  input.edges.forEach((raw: unknown, index: number) => {
    const path = `edges[${index}]`;
    if (
      !isRecord(raw) ||
      !isRecord(raw.source) ||
      !isRecord(raw.target) ||
      typeof raw.source.nodeId !== 'string' ||
      typeof raw.source.portId !== 'string' ||
      typeof raw.target.nodeId !== 'string'
    ) {
      out.error('EDGE_INVALID', 'edge must be { source: { nodeId, portId }, target: { nodeId } }', {
        path,
      });
      return;
    }
    const { nodeId, portId } = raw.source as { nodeId: string; portId: string };
    const targetId = raw.target.nodeId as string;
    if (!nodes.has(nodeId)) {
      out.error('EDGE_INVALID', `edge source ${nodeId} is unknown`, { path });
      return;
    }
    if (!portsOf.get(nodeId)!.includes(portId)) {
      out.error('PORT_UNKNOWN', `node ${nodeId} has no port ${portId}`, { nodeId, portId, path });
      return;
    }
    if (!nodes.has(targetId)) {
      out.error('EDGE_TARGET_UNKNOWN', `edge target ${targetId} is unknown`, {
        nodeId,
        portId,
        path,
      });
      return;
    }
    if (targetId === trigger.nodeId) {
      out.error('EDGE_TARGET_TRIGGER', 'an edge cannot return to the trigger', {
        nodeId,
        portId,
        path,
      });
      return;
    }
    const ports = next.get(nodeId)!;
    if (ports[portId] !== undefined) {
      out.error('PORT_CONNECTED_TWICE', `port ${portId} of ${nodeId} is connected twice`, {
        nodeId,
        portId,
        path,
      });
      return;
    }
    ports[portId] = targetId;
  });
  for (const [id, ports] of portsOf)
    for (const portId of ports)
      if (next.get(id)![portId] === undefined && !isOptionalPort(nodes.get(id)!, portId))
        out.error('PORT_UNCONNECTED', `port ${portId} of ${id} must lead to a node`, {
          nodeId: id,
          portId,
        });

  // fallback
  const settings = input.settings;
  const fallbackNodeId = isRecord(settings) ? settings.fallbackNodeId : undefined;
  if (typeof fallbackNodeId !== 'string' || !fallbackNodeId) {
    out.error('FALLBACK_MISSING', 'a fallback node is required', {
      path: 'settings.fallbackNodeId',
    });
  } else if (!nodes.has(fallbackNodeId) || fallbackNodeId === trigger.nodeId) {
    out.error('FALLBACK_INVALID', 'fallback must be an existing step node', {
      path: 'settings.fallbackNodeId',
    });
  }

  // reachability and cycles
  const reachable = new Set<string>();
  const stack = [trigger.nodeId, ...(typeof fallbackNodeId === 'string' ? [fallbackNodeId] : [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (reachable.has(id) || !nodes.has(id)) continue;
    reachable.add(id);
    stack.push(...Object.values(next.get(id) ?? {}));
  }
  for (const id of nodes.keys())
    if (!reachable.has(id))
      out.warning('NODE_UNREACHABLE', `node ${id} cannot be reached`, { nodeId: id });
  const cycleAt = findCycleWithoutWait(nodes, next);
  if (cycleAt)
    out.error('CYCLE_WITHOUT_WAIT', 'a loop must pass through a node that waits for the customer', {
      nodeId: cycleAt,
    });

  if (out.hasErrors) return { ok: false, diagnostics: out.diagnostics };

  const compiledNodes: Record<string, CompiledFlowNode> = {};
  for (const [id, node] of nodes) {
    compiledNodes[id] = {
      nodeId: id,
      type: node.type,
      ...(node.label ? { label: node.label } : {}),
      config: node.type === 'TRIGGER' ? {} : node.config,
      next: next.get(id)!,
    };
  }
  return {
    ok: true,
    diagnostics: out.diagnostics,
    compiled: {
      compilerVersion: FLOW_COMPILER_VERSION,
      family,
      ...(kind === 'SUBFLOW' ? { kind, contract: contract! } : {}),
      entryNodeId: next.get(trigger.nodeId)!.next!,
      fallbackNodeId: fallbackNodeId as string,
      nodes: compiledNodes,
      variables: Object.fromEntries(scope.variables),
      references: {
        queueIds: [...scope.queueIds].sort(),
        businessHoursIds: [...scope.businessHoursIds].sort(),
        ...(family === 'VOICE' ? { promptAssetIds: [...scope.promptAssetIds].sort() } : {}),
        ...(scope.participantIds.size ? { participantIds: [...scope.participantIds].sort() } : {}),
        ...(scope.connectionIds.size ? { connectionIds: [...scope.connectionIds].sort() } : {}),
        ...(scope.identifies ? { identifiesCustomer: true as const } : {}),
        ...(scope.surveys ? { asksSurvey: true as const } : {}),
        ...(scope.subflowIds.size ? { subflowIds: [...scope.subflowIds].sort() } : {}),
        ...(scope.dataTableIds.size ? { dataTableIds: [...scope.dataTableIds].sort() } : {}),
      },
    },
  };
}

export type { FlowDocumentV1 };
