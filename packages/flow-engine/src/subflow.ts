/**
 * #1372 6e linking a flow with the subflows its SUBFLOW nodes call (flow-engine.md §5.3, §10).
 *
 * The compiler checks each flow on its own; the subflows it calls are tenant data, loaded by the host. Before a run
 * starts, and again on every turn of it, the host links the flow: each SUBFLOW node gets the compiled subflow it
 * runs. A new run takes the published version of each subflow; a running one keeps the versions it started with
 * (`FlowRunState.pins`), so publishing a subflow never changes a run under way.
 */
import type { CompiledFlowNode, CompiledFlowV1, LinkedSubflow } from './compile.js';
import { FLOW_LIMITS, type FlowStepNode, type FlowVariableType } from './document.js';

export type SubflowLinkError =
  /** not found, not published, or a pinned version that is gone */
  | 'SUBFLOW_UNAVAILABLE'
  /** the flow named is not a subflow, or is of another family */
  | 'SUBFLOW_NOT_CALLABLE'
  /** the subflow calls a flow already on the way to it */
  | 'SUBFLOW_RECURSION'
  | 'SUBFLOW_TOO_DEEP'
  /** the node's inputs or outputs do not fit the subflow's contract */
  | 'SUBFLOW_CONTRACT';

export interface SubflowVersion {
  readonly versionId: string;
  readonly compiled: CompiledFlowV1;
}

/**
 * Loads a subflow: the version `pinnedVersionId` when given, otherwise its published one. Null when there is none.
 * The host scopes it to the tenant of the run.
 */
export type SubflowLoader = (
  flowId: string,
  pinnedVersionId: string | undefined,
) => Promise<SubflowVersion | null>;

export type SubflowLinkResult =
  | {
      readonly ok: true;
      readonly compiled: CompiledFlowV1;
      /** lowercase flow id → version id, for every subflow the flow may run */
      readonly pins: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly error: SubflowLinkError;
      /** the SUBFLOW node of the flow given that leads to the problem */
      readonly nodeId: string;
      readonly flowId: string;
      readonly detail?: string;
    };

type SubflowConfig = Extract<FlowStepNode, { type: 'SUBFLOW' }>['config'];

class LinkFailure extends Error {
  constructor(
    readonly error: SubflowLinkError,
    readonly flowId: string,
    readonly detail?: string,
  ) {
    super(error);
  }
}

/**
 * Links `root` (the compiled flow `rootFlowId`) with every subflow it may call, down to `FLOW_LIMITS.subflowDepth`
 * levels. With `pins`, each subflow listed is loaded at that version. One flow runs at one version in a run, however
 * many nodes call it.
 */
export async function linkSubflows(
  rootFlowId: string,
  root: CompiledFlowV1,
  load: SubflowLoader,
  pins: Readonly<Record<string, string>> = {},
): Promise<SubflowLinkResult> {
  const loaded = new Map<string, SubflowVersion | null>();
  const fetch = async (flowId: string): Promise<SubflowVersion | null> => {
    if (!loaded.has(flowId)) loaded.set(flowId, await load(flowId, pins[flowId]));
    return loaded.get(flowId)!;
  };

  const link = async (
    flow: CompiledFlowV1,
    path: readonly string[],
    rootNodeId: string | undefined,
  ): Promise<CompiledFlowV1> => {
    const calls = subflowNodes(flow);
    if (!calls.length) return flow;
    const subflows: Record<string, LinkedSubflow> = {};
    for (const node of calls) {
      const config = node.config as SubflowConfig;
      const flowId = config.flowId.toLowerCase();
      const at = rootNodeId ?? node.nodeId;
      try {
        if (path.includes(flowId)) throw new LinkFailure('SUBFLOW_RECURSION', flowId);
        if (path.length > FLOW_LIMITS.subflowDepth)
          throw new LinkFailure('SUBFLOW_TOO_DEEP', flowId);
        const version = await fetch(flowId);
        if (!version) throw new LinkFailure('SUBFLOW_UNAVAILABLE', flowId);
        const child = version.compiled;
        if (child.kind !== 'SUBFLOW' || child.family !== root.family)
          throw new LinkFailure('SUBFLOW_NOT_CALLABLE', flowId);
        const mismatch = contractMismatch(flow, config, child);
        if (mismatch) throw new LinkFailure('SUBFLOW_CONTRACT', flowId, mismatch);
        subflows[node.nodeId] = {
          flowId,
          versionId: version.versionId,
          compiled: await link(child, [...path, flowId], at),
        };
      } catch (error) {
        if (!(error instanceof LinkFailure) || rootNodeId !== undefined) throw error;
        throw new RootFailure(node.nodeId, error);
      }
    }
    return { ...flow, subflows };
  };

  try {
    const compiled = await link(root, [rootFlowId.toLowerCase()], undefined);
    const linked: Record<string, string> = {};
    for (const [flowId, version] of loaded) if (version) linked[flowId] = version.versionId;
    return {
      ok: true,
      compiled: { ...compiled, references: mergedReferences(compiled) },
      pins: linked,
    };
  } catch (error) {
    if (!(error instanceof RootFailure)) throw error;
    return {
      ok: false,
      error: error.failure.error,
      nodeId: error.nodeId,
      flowId: error.failure.flowId,
      ...(error.failure.detail ? { detail: error.failure.detail } : {}),
    };
  }
}

class RootFailure extends Error {
  constructor(
    readonly nodeId: string,
    readonly failure: LinkFailure,
  ) {
    super(failure.error);
  }
}

function subflowNodes(flow: CompiledFlowV1): CompiledFlowNode[] {
  return Object.values(flow.nodes).filter((node) => node.type === 'SUBFLOW');
}

/** Why a call does not fit the subflow's contract, or undefined when it does. */
function contractMismatch(
  caller: CompiledFlowV1,
  config: SubflowConfig,
  child: CompiledFlowV1,
): string | undefined {
  const contract = child.contract;
  if (!contract) return 'the subflow has no contract';
  const given = new Set<string>();
  for (const input of config.inputs ?? []) {
    const slot = contract.inputs.find((candidate) => candidate.key === input.key);
    if (!slot) return `${input.key} is not an input of the subflow`;
    given.add(input.key);
    const source = input.source;
    if ('var' in source) {
      const declaration = caller.variables[source.var];
      if (!declaration) return `${source.var} is not declared`;
      if (declaration.type !== slot.type) return `${input.key} must be ${slot.type}`;
      // a value given in confidence stays protected inside the subflow
      if (declaration.sensitive && !slot.sensitive) return `${input.key} must be sensitive`;
    } else if (source.value !== null && typeOf(source.value) !== slot.type)
      return `${input.key} must be ${slot.type}`;
  }
  for (const slot of contract.inputs)
    if (slot.required && !given.has(slot.key)) return `${slot.key} is required`;
  for (const output of config.outputs ?? []) {
    const slot = contract.outputs.find((candidate) => candidate.key === output.key);
    if (!slot) return `${output.key} is not an output of the subflow`;
    const declaration = caller.variables[output.var];
    if (!declaration) return `${output.var} is not declared`;
    if (declaration.type !== slot.type) return `${output.var} must be ${slot.type}`;
    if (slot.sensitive && !declaration.sensitive) return `${output.var} must be sensitive`;
  }
  return undefined;
}

function typeOf(value: string | number | boolean): FlowVariableType {
  return typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'boolean';
}

/** Every flow of a linked flow: itself, then its subflows, depth first. */
export function* linkedFlows(root: CompiledFlowV1): Generator<CompiledFlowV1> {
  yield root;
  for (const linked of Object.values(root.subflows ?? {})) yield* linkedFlows(linked.compiled);
}

/** Every node of a linked flow and of the subflows it calls, for a host loading what nodes need. */
export function* linkedNodes(root: CompiledFlowV1): Generator<CompiledFlowNode> {
  for (const flow of linkedFlows(root)) yield* Object.values(flow.nodes);
}

/** The references of a linked flow and its subflows together, so that a host loads all a run may need. */
function mergedReferences(root: CompiledFlowV1): CompiledFlowV1['references'] {
  const union = (pick: (flow: CompiledFlowV1) => readonly string[] | undefined) => {
    const all = new Set<string>();
    for (const flow of linkedFlows(root)) for (const id of pick(flow) ?? []) all.add(id);
    return [...all].sort();
  };
  const optional = (
    key: 'promptAssetIds' | 'participantIds' | 'connectionIds' | 'subflowIds' | 'dataTableIds',
  ) => {
    const ids = union((flow) => flow.references[key]);
    return ids.length || root.references[key] ? { [key]: ids } : {};
  };
  const identifies = [...linkedFlows(root)].some((flow) => flow.references.identifiesCustomer);
  const surveys = [...linkedFlows(root)].some((flow) => flow.references.asksSurvey);
  return {
    queueIds: union((flow) => flow.references.queueIds),
    businessHoursIds: union((flow) => flow.references.businessHoursIds),
    ...optional('promptAssetIds'),
    ...optional('participantIds'),
    ...optional('connectionIds'),
    ...optional('subflowIds'),
    // #1372 6f a subflow's lookups read tables too
    ...optional('dataTableIds'),
    ...(identifies ? { identifiesCustomer: true as const } : {}),
    ...(surveys ? { asksSurvey: true as const } : {}),
  };
}
