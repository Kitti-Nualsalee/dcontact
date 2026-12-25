/**
 * #1201 round 2: the Console-side model of the Flow Designer.
 *
 * - The document being edited is `server snapshot + commands`; the canvas and the outline send the same
 *   commands into one reducer, so the two views never disagree.
 * - Local diagnostics come from the same compiler the server runs (`@d-contact/flow-engine`), so the
 *   designer sees what blocks publishing while typing. The server still decides: it also checks that the
 *   queues and schedules referenced exist and are usable.
 * - Layout is presentation only; the compiler never reads it.
 */
import {
  FLOW_LIMITS,
  FLOW_NODE_TYPES_BY_FAMILY,
  compileFlow,
  outputPorts,
  type FlowDiagnostic,
  type FlowDocumentV1,
  type FlowEdge,
  type FlowNode,
  type FlowStepNode,
  type FlowStepNodeType,
  type FlowVariableDeclaration,
} from '@d-contact/flow-engine';

export type FlowCommand =
  | {
      type: 'ADD_NODE';
      nodeType: FlowStepNodeType;
      /** the variant of COLLECT (`TEXT`, `DIGITS`) or CONDITION (`EXPRESSION`, `QUEUE_STATUS`) to start from */
      variant?: string;
      at?: { x: number; y: number };
      after?: { nodeId: string; portId: string };
    }
  | { type: 'REMOVE_NODE'; nodeId: string }
  | { type: 'UPDATE_NODE'; nodeId: string; node: FlowStepNode }
  | { type: 'CONNECT'; nodeId: string; portId: string; targetId: string | null }
  | { type: 'MOVE'; nodeId: string; x: number; y: number }
  | { type: 'LAYOUT'; positions: Readonly<Record<string, { x: number; y: number }>> }
  | { type: 'SET_FALLBACK'; nodeId: string }
  | {
      type: 'UPSERT_VARIABLE';
      previousKey?: string;
      variable: FlowVariableDeclaration;
      /** #1372 6e a subflow: whether callers give this value, and whether it goes back to them */
      contract?: ContractRole;
    }
  | { type: 'REMOVE_VARIABLE'; key: string };

/** #1372 6e the part a variable of a subflow plays in its contract */
export interface ContractRole {
  input: 'none' | 'optional' | 'required';
  output: boolean;
}

/** #1372 6e the role a variable has in the contract of a subflow document */
export function contractRole(document: FlowDocumentV1, key: string): ContractRole {
  const input = document.contract?.inputs.find((item) => item.key === key);
  return {
    input: input ? (input.required ? 'required' : 'optional') : 'none',
    output: document.contract?.outputs.some((item) => item.key === key) ?? false,
  };
}

/** the contract with `key` renamed to `next` (or left out when `next` is null), in the order it had */
function withContractKey(
  document: FlowDocumentV1,
  key: string,
  next: string | null,
  role?: ContractRole,
): FlowDocumentV1['contract'] {
  const contract = document.contract;
  if (!contract) return contract;
  const current = role ?? contractRole(document, key);
  const inputs = contract.inputs.filter((item) => item.key !== key);
  const outputs = contract.outputs.filter((item) => item.key !== key);
  const inputAt = contract.inputs.findIndex((item) => item.key === key);
  const outputAt = contract.outputs.findIndex((item) => item.key === key);
  if (next && current.input !== 'none')
    inputs.splice(inputAt < 0 ? inputs.length : inputAt, 0, {
      key: next,
      ...(current.input === 'required' ? { required: true } : {}),
    });
  if (next && current.output)
    outputs.splice(outputAt < 0 ? outputs.length : outputAt, 0, { key: next });
  return { inputs, outputs };
}

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 80;
/** room per exit on the bottom edge, so exit names do not run into each other */
const PORT_SLOT = 76;
const COLUMN_GAP = 48;
const ROW_GAP = 96;
const NEW_NODE_GAP = NODE_HEIGHT + ROW_GAP;
const MARGIN = 40;

/** the node types the palette offers for a family, grouped as the Designer shows them */
export const PALETTE: Readonly<Record<'basic' | 'advanced', readonly FlowStepNodeType[]>> = {
  basic: ['PLAY', 'COLLECT', 'CONDITION', 'QUEUE', 'END'],
  advanced: [
    'SETVAR',
    'IDENTIFY',
    'LOOKUP',
    'CALLBACK',
    'VOICEMAIL',
    'TRANSFER',
    'BOT',
    'API',
    'SUBFLOW',
    'SURVEY',
  ],
};

export function paletteFor(family: FlowDocumentV1['family']) {
  const allowed = new Set(FLOW_NODE_TYPES_BY_FAMILY[family]);
  return {
    basic: PALETTE.basic.filter((type) => allowed.has(type)),
    advanced: PALETTE.advanced.filter((type) => allowed.has(type)),
  };
}

/** a new node of a type, ready to edit: every required field has a value the designer then changes */
export function defaultNode(
  type: FlowStepNodeType,
  nodeId: string,
  variant?: string,
  family: FlowDocumentV1['family'] = 'CHAT',
): FlowStepNode {
  if (family === 'VOICE') {
    const node = defaultVoiceNode(type, nodeId, variant);
    if (node) return node;
  }
  if (type === 'COLLECT' && variant === 'TEXT')
    return {
      nodeId,
      type,
      config: {
        mode: 'TEXT',
        prompt: { th: '', en: '' },
        assign: '',
        timeoutSec: 300,
        maxAttempts: 2,
      },
    };
  if (type === 'CONDITION' && variant === 'QUEUE_STATUS')
    return {
      nodeId,
      type,
      config: {
        kind: 'QUEUE_STATUS',
        queueId: '',
        metric: 'AVAILABLE_AGENTS',
        operator: 'gt',
        value: 0,
      },
    };
  if (type === 'CONDITION' && variant === 'EXPRESSION')
    return {
      nodeId,
      type,
      config: {
        kind: 'EXPRESSION',
        branches: [
          {
            portId: 'branch1',
            expression: {
              language: 'DC_EXPR',
              version: 1,
              expression: {
                type: 'comparison',
                operator: 'eq',
                left: { type: 'ref', path: ['vars', 'topic'] },
                right: { type: 'literal', value: '' },
              },
            },
          },
        ],
      },
    };
  switch (type) {
    case 'PLAY':
      return { nodeId, type, config: { text: { th: '', en: '' } } };
    case 'COLLECT':
      return {
        nodeId,
        type,
        config: {
          mode: 'QUICK_REPLY',
          prompt: { th: '', en: '' },
          options: [
            { portId: 'option1', label: { th: '', en: '' } },
            { portId: 'option2', label: { th: '', en: '' } },
          ],
          timeoutSec: 300,
          maxAttempts: 2,
        },
      };
    case 'CONDITION':
      return { nodeId, type, config: { kind: 'BUSINESS_HOURS', scheduleId: '' } };
    case 'SETVAR':
      return { nodeId, type, config: { assignments: [] } };
    case 'BOT':
      return {
        nodeId,
        type,
        config: {
          participantId: '',
          turnTimeoutSec: 20,
          idleTimeoutSec: 300,
          sessionTimeoutSec: 1_800,
          maxTurns: 20,
        },
      };
    case 'API':
      return {
        nodeId,
        type,
        config: { connectionId: '', method: 'GET', timeoutMs: 2_000, retries: 1 },
      };
    case 'QUEUE':
      return { nodeId, type, config: { queue: { value: '' } } };
    case 'IDENTIFY':
      return { nodeId, type, config: { assign: [] } };
    case 'LOOKUP':
      return { nodeId, type, config: { tableId: '', key: { var: '' }, assign: [] } };
    case 'CALLBACK':
      return { nodeId, type, config: { queueId: '' } };
    case 'VOICEMAIL':
      return { nodeId, type, config: { maxSec: 60, queueId: '' } };
    case 'TRANSFER':
      return { nodeId, type, config: { number: '', ringSec: 30 } };
    case 'SUBFLOW':
      return { nodeId, type, config: { flowId: '', inputs: [], outputs: [] } };
    case 'SURVEY':
      return {
        nodeId,
        type,
        config: {
          kind: 'CSAT',
          prompt: {},
          timeoutSec: 300,
          maxAttempts: 2,
          samplePercent: 100,
          suppressDays: FLOW_LIMITS.surveySuppressDaysDefault,
        },
      };
    case 'END':
      return { nodeId, type, config: {} };
  }
}

/** what a step of a voice flow starts as, where it differs from a chat flow */
function defaultVoiceNode(
  type: FlowStepNodeType,
  nodeId: string,
  variant?: string,
): FlowStepNode | null {
  const ask = { audio: {}, timeoutSec: 5, maxAttempts: 3 };
  switch (type) {
    case 'PLAY':
      return { nodeId, type, config: { audio: {} } };
    case 'COLLECT':
      return variant === 'DIGITS'
        ? {
            nodeId,
            type,
            config: {
              mode: 'DIGITS',
              ...ask,
              assign: '',
              minDigits: 1,
              maxDigits: 10,
              terminator: '#',
              interDigitSec: 3,
            },
          }
        : {
            nodeId,
            type,
            config: {
              mode: 'MENU',
              ...ask,
              options: [
                { portId: 'option1', key: '1' },
                { portId: 'option2', key: '2' },
              ],
            },
          };
    case 'QUEUE':
      return { nodeId, type, config: { queue: { value: '' }, waiting: { maxWaitSec: 600 } } };
    case 'SURVEY':
      return {
        nodeId,
        type,
        config: {
          kind: 'CSAT',
          audio: {},
          timeoutSec: 5,
          maxAttempts: 2,
          samplePercent: 100,
          suppressDays: FLOW_LIMITS.surveySuppressDaysDefault,
        },
      };
    case 'BOT':
      // #1365 a voice bot answers once, when it hangs up: no turns and no idle time
      return {
        nodeId,
        type,
        config: { participantId: '', turnTimeoutSec: 20, sessionTimeoutSec: 600 },
      };
    default:
      return null;
  }
}

/** a node id not used yet, readable in the outline: `collect3` */
export function nextNodeId(document: FlowDocumentV1, type: FlowStepNodeType): string {
  const used = new Set([document.trigger.nodeId, ...document.nodes.map((node) => node.nodeId)]);
  const base = type.toLowerCase();
  for (let index = 1; ; index++) if (!used.has(`${base}${index}`)) return `${base}${index}`;
}

function nextEdgeId(document: FlowDocumentV1): string {
  const used = new Set(document.edges.map((edge) => edge.edgeId));
  for (let index = document.edges.length + 1; ; index++)
    if (!used.has(`e${index}`)) return `e${index}`;
}

export function allNodes(document: FlowDocumentV1): FlowNode[] {
  return [document.trigger, ...document.nodes];
}

export function findNode(document: FlowDocumentV1, nodeId: string): FlowNode | undefined {
  return allNodes(document).find((node) => node.nodeId === nodeId);
}

export function edgeFrom(
  document: FlowDocumentV1,
  nodeId: string,
  portId: string,
): FlowEdge | undefined {
  return document.edges.find(
    (edge) => edge.source.nodeId === nodeId && edge.source.portId === portId,
  );
}

/**
 * The reading order of the outline and of keyboard focus on the canvas: from the trigger, depth first
 * along each node's ports in their order, then any node nothing reaches.
 */
export function outlineOrder(document: FlowDocumentV1): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (nodeId: string) => {
    if (seen.has(nodeId)) return;
    const node = findNode(document, nodeId);
    if (!node) return;
    seen.add(nodeId);
    order.push(nodeId);
    for (const portId of outputPorts(node)) {
      const edge = edgeFrom(document, nodeId, portId);
      if (edge) visit(edge.target.nodeId);
    }
  };
  visit(document.trigger.nodeId);
  for (const node of document.nodes) visit(node.nodeId);
  return order;
}

export function nodeWidth(node: FlowNode): number {
  return Math.max(NODE_WIDTH, outputPorts(node).length * PORT_SLOT);
}

/**
 * A tidy top-to-bottom layout: each step sits under the step that first reaches it (outline order), leaves
 * take the next free column and a parent is centred over its children. Steps nothing reaches follow on the right.
 */
export function autoLayout(document: FlowDocumentV1): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const seen = new Set<string>();
  let nextX = MARGIN;
  const place = (nodeId: string, depth: number): { left: number; right: number } => {
    const node = findNode(document, nodeId)!;
    const children: string[] = [];
    for (const portId of outputPorts(node)) {
      const target = edgeFrom(document, nodeId, portId)?.target.nodeId;
      if (target && !seen.has(target) && findNode(document, target)) {
        seen.add(target);
        children.push(target);
      }
    }
    const width = nodeWidth(node);
    const y = MARGIN + depth * NEW_NODE_GAP;
    if (children.length === 0) {
      positions.set(nodeId, { x: nextX, y });
      nextX += width + COLUMN_GAP;
      return { left: nextX - width - COLUMN_GAP, right: nextX - COLUMN_GAP };
    }
    const spans = children.map((child) => place(child, depth + 1));
    const center = (spans[0]!.left + spans.at(-1)!.right) / 2;
    const x = Math.max(MARGIN, Math.round(center - width / 2));
    positions.set(nodeId, { x, y });
    if (x + width + COLUMN_GAP > nextX) nextX = x + width + COLUMN_GAP;
    return { left: Math.min(x, spans[0]!.left), right: Math.max(x + width, spans.at(-1)!.right) };
  };
  seen.add(document.trigger.nodeId);
  place(document.trigger.nodeId, 0);
  for (const node of document.nodes)
    if (!seen.has(node.nodeId)) {
      seen.add(node.nodeId);
      place(node.nodeId, 0);
    }
  return positions;
}

/** where every step is drawn: the stored position, or the automatic layout for steps never moved */
export function layoutOf(document: FlowDocumentV1): Map<string, { x: number; y: number }> {
  const automatic = autoLayout(document);
  const stored = document.layout?.nodes ?? {};
  return new Map(
    [...automatic].map(([nodeId, point]) => [nodeId, stored[nodeId] ?? point] as const),
  );
}

export function positionOf(document: FlowDocumentV1, nodeId: string): { x: number; y: number } {
  return layoutOf(document).get(nodeId) ?? { x: MARGIN, y: MARGIN };
}

function withLayout(
  document: FlowDocumentV1,
  nodeId: string,
  point: { x: number; y: number } | null,
): FlowDocumentV1['layout'] {
  const nodes = { ...(document.layout?.nodes ?? {}) };
  if (point) nodes[nodeId] = { x: Math.round(point.x), y: Math.round(point.y) };
  else delete nodes[nodeId];
  return { ...(document.layout ?? {}), nodes };
}

/** Edges whose port no longer exists (an option removed) are dropped with the change that removed it. */
function pruneEdges(document: FlowDocumentV1): FlowDocumentV1 {
  const ports = new Map(
    allNodes(document).map((node) => [node.nodeId, new Set(outputPorts(node))]),
  );
  return {
    ...document,
    edges: document.edges.filter(
      (edge) =>
        ports.get(edge.source.nodeId)?.has(edge.source.portId) && ports.has(edge.target.nodeId),
    ),
  };
}

export function applyCommand(document: FlowDocumentV1, command: FlowCommand): FlowDocumentV1 {
  switch (command.type) {
    case 'ADD_NODE': {
      if (document.nodes.length >= FLOW_LIMITS.nodes) return document;
      const nodeId = nextNodeId(document, command.nodeType);
      const node = defaultNode(command.nodeType, nodeId, command.variant, document.family);
      let next: FlowDocumentV1 = { ...document, nodes: [...document.nodes, node] };
      // without an explicit point the automatic layout places it under the step it follows
      if (command.at) next = { ...next, layout: withLayout(next, nodeId, command.at) };
      if (command.after)
        next = applyCommand(next, { type: 'CONNECT', ...command.after, targetId: nodeId });
      return next;
    }
    case 'REMOVE_NODE': {
      if (command.nodeId === document.trigger.nodeId) return document;
      const next: FlowDocumentV1 = {
        ...document,
        nodes: document.nodes.filter((node) => node.nodeId !== command.nodeId),
        edges: document.edges.filter(
          (edge) => edge.source.nodeId !== command.nodeId && edge.target.nodeId !== command.nodeId,
        ),
        layout: withLayout(document, command.nodeId, null),
      };
      return next;
    }
    case 'UPDATE_NODE': {
      if (command.node.nodeId !== command.nodeId) return document;
      return pruneEdges({
        ...document,
        nodes: document.nodes.map((node) => (node.nodeId === command.nodeId ? command.node : node)),
      });
    }
    case 'CONNECT': {
      const edges = document.edges.filter(
        (edge) => !(edge.source.nodeId === command.nodeId && edge.source.portId === command.portId),
      );
      if (command.targetId === null) return { ...document, edges };
      if (!findNode(document, command.targetId) || command.targetId === document.trigger.nodeId)
        return document;
      return {
        ...document,
        edges: [
          ...edges,
          {
            edgeId: nextEdgeId(document),
            source: { nodeId: command.nodeId, portId: command.portId },
            target: { nodeId: command.targetId },
          },
        ],
      };
    }
    case 'MOVE':
      return { ...document, layout: withLayout(document, command.nodeId, command) };
    case 'LAYOUT':
      return {
        ...document,
        layout: { ...(document.layout ?? {}), nodes: { ...command.positions } },
      };
    case 'SET_FALLBACK':
      return { ...document, settings: { ...document.settings, fallbackNodeId: command.nodeId } };
    case 'UPSERT_VARIABLE': {
      const key = command.previousKey ?? command.variable.key;
      const exists = document.variables.some((variable) => variable.key === key);
      return {
        ...document,
        ...(document.contract
          ? { contract: withContractKey(document, key, command.variable.key, command.contract) }
          : {}),
        variables: exists
          ? document.variables.map((variable) =>
              variable.key === key ? command.variable : variable,
            )
          : [...document.variables, command.variable],
      };
    }
    case 'REMOVE_VARIABLE':
      return {
        ...document,
        ...(document.contract ? { contract: withContractKey(document, command.key, null) } : {}),
        variables: document.variables.filter((variable) => variable.key !== command.key),
      };
  }
}

/** what the compiler says about the document, keyed by node for the canvas badges */
export function localDiagnostics(document: FlowDocumentV1): {
  diagnostics: FlowDiagnostic[];
  byNode: Map<string, FlowDiagnostic[]>;
  errors: number;
} {
  const { diagnostics } = compileFlow(document);
  const byNode = new Map<string, FlowDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const nodeId = diagnosticNode(diagnostic);
    if (!nodeId) continue;
    byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), diagnostic]);
  }
  return {
    diagnostics,
    byNode,
    errors: diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length,
  };
}

export function diagnosticNode(diagnostic: FlowDiagnostic): string | null {
  return diagnostic.nodeId ?? null;
}

// ───────────────────────────── editor state ─────────────────────────────

export interface EditorState {
  /** the version the editor opened (a draft, or a published/archived one read-only) */
  base: FlowDocumentV1;
  commands: FlowCommand[];
  /** undone commands, for redo */
  undone: FlowCommand[];
  selectedNodeId: string | null;
}

export type EditorAction =
  | { type: 'command'; command: FlowCommand }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'select'; nodeId: string | null }
  | { type: 'reset'; base: FlowDocumentV1 }
  | { type: 'saved'; base: FlowDocumentV1 };

export function initialEditor(base: FlowDocumentV1): EditorState {
  return { base, commands: [], undone: [], selectedNodeId: null };
}

export function editorDocument(state: EditorState): FlowDocumentV1 {
  return state.commands.reduce(applyCommand, state.base);
}

export function isDirty(state: EditorState): boolean {
  return state.commands.length > 0;
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'command': {
      const before = editorDocument(state);
      const after = applyCommand(before, action.command);
      if (after === before) return state;
      const selectedNodeId =
        action.command.type === 'ADD_NODE'
          ? (after.nodes.at(-1)?.nodeId ?? state.selectedNodeId)
          : action.command.type === 'REMOVE_NODE' && action.command.nodeId === state.selectedNodeId
            ? null
            : state.selectedNodeId;
      return {
        ...state,
        commands: [...state.commands, action.command],
        undone: [],
        selectedNodeId,
      };
    }
    case 'undo': {
      const last = state.commands.at(-1);
      if (!last) return state;
      const commands = state.commands.slice(0, -1);
      const document = commands.reduce(applyCommand, state.base);
      const selectedNodeId =
        state.selectedNodeId && findNode(document, state.selectedNodeId)
          ? state.selectedNodeId
          : null;
      return { ...state, commands, undone: [last, ...state.undone], selectedNodeId };
    }
    case 'redo': {
      const [next, ...rest] = state.undone;
      if (!next) return state;
      return { ...state, commands: [...state.commands, next], undone: rest };
    }
    case 'select':
      return { ...state, selectedNodeId: action.nodeId };
    case 'reset':
      return initialEditor(action.base);
    case 'saved':
      // the saved document becomes the new base; the selection stays
      return { ...initialEditor(action.base), selectedNodeId: state.selectedNodeId };
  }
}
