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
      at?: { x: number; y: number };
      after?: { nodeId: string; portId: string };
    }
  | { type: 'REMOVE_NODE'; nodeId: string }
  | { type: 'UPDATE_NODE'; nodeId: string; node: FlowStepNode }
  | { type: 'CONNECT'; nodeId: string; portId: string; targetId: string | null }
  | { type: 'MOVE'; nodeId: string; x: number; y: number }
  | { type: 'SET_FALLBACK'; nodeId: string }
  | { type: 'UPSERT_VARIABLE'; previousKey?: string; variable: FlowVariableDeclaration }
  | { type: 'REMOVE_VARIABLE'; key: string };

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 80;
const NEW_NODE_GAP = 140;

/** the node types the palette offers for a family, grouped as the Designer shows them */
export const PALETTE: Readonly<Record<'basic' | 'advanced', readonly FlowStepNodeType[]>> = {
  basic: ['PLAY', 'COLLECT', 'CONDITION', 'QUEUE', 'END'],
  advanced: ['SETVAR'],
};

export function paletteFor(family: FlowDocumentV1['family']) {
  const allowed = new Set(FLOW_NODE_TYPES_BY_FAMILY[family]);
  return {
    basic: PALETTE.basic.filter((type) => allowed.has(type)),
    advanced: PALETTE.advanced.filter((type) => allowed.has(type)),
  };
}

/** a new node of a type, ready to edit: every required field has a value the designer then changes */
export function defaultNode(type: FlowStepNodeType, nodeId: string): FlowStepNode {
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
    case 'QUEUE':
      return { nodeId, type, config: { queue: { value: '' } } };
    case 'END':
      return { nodeId, type, config: {} };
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

export function positionOf(document: FlowDocumentV1, nodeId: string): { x: number; y: number } {
  const stored = document.layout?.nodes?.[nodeId];
  if (stored) return stored;
  const index = outlineOrder(document).indexOf(nodeId);
  return { x: 80, y: 40 + Math.max(index, 0) * NEW_NODE_GAP };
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
      const node = defaultNode(command.nodeType, nodeId);
      let next: FlowDocumentV1 = { ...document, nodes: [...document.nodes, node] };
      const anchor = command.after ? positionOf(document, command.after.nodeId) : null;
      const at = command.at ?? (anchor ? { x: anchor.x, y: anchor.y + NEW_NODE_GAP } : null);
      if (at) next = { ...next, layout: withLayout(next, nodeId, at) };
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
    case 'SET_FALLBACK':
      return { ...document, settings: { ...document.settings, fallbackNodeId: command.nodeId } };
    case 'UPSERT_VARIABLE': {
      const key = command.previousKey ?? command.variable.key;
      const exists = document.variables.some((variable) => variable.key === key);
      return {
        ...document,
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
