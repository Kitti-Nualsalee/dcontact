/**
 * #1372 6e loading and linking the subflows a flow calls (flow-engine.md §5.3), for authoring and for the hosts
 * that run flows.
 */
import { Prisma } from '@d-contact/db';
import { linkSubflows, type CompiledFlowV1, type SubflowLoader } from '@d-contact/flow-engine';

type Tx = Prisma.TransactionClient;

/**
 * #1372 6e loads a subflow of the tenant: its published version, or the version given. `lock` holds the subflow's
 * row so that it is not published again before this transaction commits (a publish locks its own row first)
 */
export function subflowLoader(tx: Tx, tenantId: string, lock = false): SubflowLoader {
  return async (flowId, pinnedVersionId) => {
    const rows = await tx.$queryRaw<{ id: string; compiled: CompiledFlowV1 | null }[]>(Prisma.sql`
      SELECT v.id, v.compiled FROM flows f
      JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.flow_id = f.id
      WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${flowId}::uuid AND f.kind = 'SUBFLOW'
        AND ${
          pinnedVersionId
            ? Prisma.sql`v.id = ${pinnedVersionId}::uuid`
            : Prisma.sql`v.id = f.published_version_id`
        }
      ${lock ? Prisma.sql`FOR SHARE OF f` : Prisma.empty}`);
    const row = rows[0];
    return row?.compiled ? { versionId: row.id, compiled: row.compiled } : null;
  };
}

/**
 * The flow a host gives the engine: linked with the published subflows when a run starts, or with the versions it
 * started with (`pins`) on each turn after. A flow that cannot be linked runs as it is: its SUBFLOW step fails to the
 * fallback, and a run already inside a subflow that is gone ends in the entry's queue (the engine decides both).
 */
export async function linkedFlow(
  tx: Tx,
  tenantId: string,
  flowId: string,
  compiled: CompiledFlowV1,
  pins?: Readonly<Record<string, string>>,
): Promise<CompiledFlowV1> {
  if (!compiled.references.subflowIds?.length) return compiled;
  const load = subflowLoader(tx, tenantId);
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
