/**
 * #1372 6e the voice subflows a call's flow runs (flow-engine.md §5.3). A new call takes the published version of
 * each; a call under way keeps the versions it started with (`FlowRunState.pins`).
 */
import { Prisma } from '@d-contact/db';
import { linkSubflows, type CompiledFlowV1, type SubflowLoader } from '@d-contact/flow-engine';

type Tx = Prisma.TransactionClient;

function voiceSubflowLoader(tx: Tx, tenantId: string): SubflowLoader {
  return async (flowId, pinnedVersionId) => {
    const [row] = await tx.$queryRaw<{ id: string; compiled: CompiledFlowV1 | null }[]>`
      SELECT v.id,v.compiled FROM flows f
      JOIN flow_versions v ON v.tenant_id=f.tenant_id AND v.flow_id=f.id
      WHERE f.tenant_id=${tenantId}::uuid AND f.id=${flowId}::uuid AND f.kind='SUBFLOW' AND f.family='VOICE'
        AND ${
          pinnedVersionId
            ? Prisma.sql`v.id=${pinnedVersionId}::uuid`
            : Prisma.sql`v.id=f.published_version_id`
        }`;
    return row?.compiled ? { versionId: row.id, compiled: row.compiled } : null;
  };
}

/**
 * The flow of a call as the engine runs it. One that cannot be linked runs as it is: its SUBFLOW step fails to the
 * fallback, and a call already inside a subflow that is gone goes to the number's queue (the engine decides both).
 */
export async function linkedVoiceFlow(
  tx: Tx,
  tenantId: string,
  flowId: string,
  compiled: CompiledFlowV1,
  pins?: Readonly<Record<string, string>>,
): Promise<CompiledFlowV1> {
  if (!compiled.references.subflowIds?.length) return compiled;
  const load = voiceSubflowLoader(tx, tenantId);
  const linked = await linkSubflows(
    flowId,
    compiled,
    // a run under way never takes a subflow it did not start with: one that started unlinked stays unlinked
    pins
      ? (subflowId, versionId) => (versionId ? load(subflowId, versionId) : Promise.resolve(null))
      : load,
    pins ?? {},
  );
  if (!linked.ok)
    console.warn(`flow ${flowId} runs without its subflows: ${linked.error} at ${linked.nodeId}`);
  return linked.ok ? linked.compiled : compiled;
}
