/**
 * #868: identity evidence and external results of People before/after switching the API version on UAT
 *
 * reads the application DB with the worker principal in a read-only transaction, then reads the Keycloak-side receipt through GET
 * of the extension with the same adapter as the worker (`readOutcome`), without calling POST, sending mail or returning a secret/token/PII
 * Keycloak acts only on operations the application recorded first, so walking every operation/step/generation from the DB catches both
 * a mismatching receipt and a provider-side result that the application has no record of
 */
import { createHash } from 'node:crypto';
import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { digest } from './tenant-voice-catalog.js';
import { normalizePeopleCreate, peopleCreateDigest } from './tenant-people-input.js';
import type { PeopleStep, PeopleStepOutcome, PeopleWorkerClaim } from './tenant-people-worker.js';
import type {
  PeopleInvitationAttempt,
  PeopleInvitationOutcome,
  PeopleInvitationPreparation,
} from './tenant-people-invitation-worker.js';
import type {
  PeopleDisableAttempt,
  PeopleDisableOutcome,
} from './tenant-people-disable-keycloak.js';
import type {
  PeopleAccountAttempt,
  PeopleAccountOutcome,
  PeopleAccountStep,
} from './tenant-people-account-keycloak.js';

export const PEOPLE_STEPS: readonly PeopleStep[] = [
  'CREATE_IDENTITY',
  'TENANT_ROLE',
  'ORG_MEMBERSHIP',
  'VERIFY_MAPPING',
  'VERIFY_PROVISIONED',
];
const OWNER = 'uat-868-identity-evidence';
const NEVER = new Date(0);

export interface PeopleIdentityEvidenceSource {
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  readReadiness(): Promise<Record<string, unknown> | null>;
  readStep(claim: PeopleWorkerClaim): Promise<PeopleStepOutcome>;
  readInvitation(attempt: PeopleInvitationAttempt): Promise<PeopleInvitationOutcome>;
  readPreparation(attempt: PeopleInvitationAttempt): Promise<PeopleInvitationPreparation>;
  readDisable(attempt: PeopleDisableAttempt): Promise<PeopleDisableOutcome>;
  /** #998: the receipt of UPDATE_PROFILE/ENABLE_ACCOUNT; no reader but an already attempted command = PROVIDER_UNREADABLE */
  readAccountChange?(attempt: PeopleAccountAttempt): Promise<PeopleAccountOutcome>;
  /** the count of non-2xx HTTP responses or exceptions; the adapter returns UNKNOWN both when there is no receipt and when it cannot be read */
  requestFailures(): number;
  /** readiness that must be true per the runtime flag, e.g. invitationReady when invitations are enabled */
  requiredReadiness?: readonly ('invitationReady' | 'disableReady' | 'accountReady')[];
}

type Recorded = { outcome: string; receiptRef: string | null; reasonCode?: string };
export interface PeopleIdentityMismatch {
  kind: 'BINDING' | 'STEP' | 'INVITATION' | 'PREPARATION' | 'DISABLE' | 'ACCOUNT_CHANGE';
  operationId: string | null;
  step?: PeopleStep;
  generation?: number;
  reason:
    | 'RECEIPT_MISMATCH'
    | 'UNRECORDED_PROVIDER_RECEIPT'
    | 'PROVIDER_UNREADABLE'
    | 'PAYLOAD_CORRUPTED'
    | 'WORKER_BINDING_DISABLED';
  application: Recorded | null;
  provider: Recorded | null;
}

interface OperationRow {
  operationId: string;
  userId: string;
  actorId: string;
  commandId: string;
  correlationId: string;
  payloadDigest: string;
  payload: unknown;
}
interface StepReceiptRow {
  operationId: string;
  step: PeopleStep;
  outcome: string;
  receiptRef: string | null;
}
interface DispatchRow {
  operationId: string;
  userId: string;
  generation: number;
  providerAttemptRef: string;
  fencingToken: string;
  leaseOwner: string;
  outcome: string | null;
  receiptRef: string | null;
}
interface PreparationRow {
  operationId: string;
  userId: string;
  generation: number;
  providerAttemptRef: string;
  fencingToken: string;
  leaseOwner: string;
  intentRef: string | null;
  notBeforeEpoch: string | null;
}
interface DisableRow {
  operationId: string;
  userId: string;
  identityId: string;
  role: 'AGENT' | 'SUPERVISOR' | 'ADMIN' | 'EMPLOYEE';
  payloadDigest: string;
  fencingToken: string;
  attempted: boolean;
  outcome: string | null;
  receiptRef: string | null;
}
interface AccountChangeRow {
  operationId: string;
  kind: PeopleAccountStep;
  userId: string;
  identityId: string;
  role: 'AGENT' | 'SUPERVISOR' | 'ADMIN' | 'EMPLOYEE';
  payloadDigest: string;
  fencingToken: string;
  displayName: string | null;
  attempted: boolean;
  outcome: string | null;
  receiptRef: string | null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function readApplication(database: PrismaClient, tenantId: string) {
  return withTenantDatabaseTransaction(
    database,
    tenantId,
    async (transaction) => {
      // the tenant set_config is the first query, and PostgreSQL still lets the transaction become read-only (but not back to read-write)
      await transaction.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      // RESTRICTIVE RLS hides every row when the binding of session_user is closed; 0 rows must not become consistency
      const [binding] = await transaction.$queryRaw<{ enabled: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM tenant_people_worker_bindings WHERE tenant_id=${tenantId}::uuid
        AND database_principal=session_user AND enabled) AS enabled`;
      const operations = await transaction.$queryRaw<OperationRow[]>`
      SELECT id::text AS "operationId",target_user_id::text AS "userId",actor_user_id::text AS "actorId",
        command_id::text AS "commandId",correlation_id::text AS "correlationId",payload_digest AS "payloadDigest",
        request_payload AS payload
      FROM tenant_people_operations WHERE tenant_id=${tenantId}::uuid ORDER BY id`;
      // the latest non-UNKNOWN receipt per step; Keycloak keeps one receipt per operation/step
      const steps = await transaction.$queryRaw<StepReceiptRow[]>`
      SELECT DISTINCT ON (operation_id,step) operation_id::text AS "operationId",step,outcome,
        provider_receipt_ref AS "receiptRef"
      FROM tenant_people_step_receipts WHERE tenant_id=${tenantId}::uuid AND outcome<>'UNKNOWN'
      ORDER BY operation_id,step,fencing_token DESC`;
      const dispatches = await transaction.$queryRaw<DispatchRow[]>`
      SELECT d.operation_id::text AS "operationId",d.user_id::text AS "userId",d.generation,
        d.provider_attempt_ref::text AS "providerAttemptRef",d.fencing_token::text AS "fencingToken",
        d.lease_owner AS "leaseOwner",r.outcome,r.receipt_ref AS "receiptRef"
      FROM tenant_people_invitation_dispatches d
      LEFT JOIN tenant_people_invitation_receipts r ON r.tenant_id=d.tenant_id AND r.provider_attempt_ref=d.provider_attempt_ref
      WHERE d.tenant_id=${tenantId}::uuid ORDER BY d.operation_id,d.generation`;
      const preparations = await transaction.$queryRaw<PreparationRow[]>`
      SELECT p.operation_id::text AS "operationId",p.user_id::text AS "userId",p.generation,
        p.provider_attempt_ref::text AS "providerAttemptRef",p.fencing_token::text AS "fencingToken",
        p.lease_owner AS "leaseOwner",proof.intent_ref AS "intentRef",proof.not_before_epoch::text AS "notBeforeEpoch"
      FROM tenant_people_invitation_preparations p
      LEFT JOIN tenant_people_invitation_preparation_proofs proof ON proof.tenant_id=p.tenant_id AND proof.provider_attempt_ref=p.provider_attempt_ref
      WHERE p.tenant_id=${tenantId}::uuid ORDER BY p.operation_id,p.generation`;
      const disables = await transaction.$queryRaw<DisableRow[]>`
      SELECT DISTINCT ON (s.id) s.id::text AS "operationId",s.user_id::text AS "userId",
        s.identity_id::text AS "identityId",s.role,s.payload_digest AS "payloadDigest",
        s.fencing_token::text AS "fencingToken",s.attempted,r.outcome,r.provider_receipt_ref AS "receiptRef"
      FROM tenant_people_disables s
      LEFT JOIN tenant_people_disable_receipts r ON r.tenant_id=s.tenant_id AND r.operation_id=s.id AND r.outcome<>'UNKNOWN'
      WHERE s.tenant_id=${tenantId}::uuid
        -- #998: a disable that was later successfully re-enabled has an UNKNOWN readback by design (the identity is enabled again), so it is not compared
        AND NOT EXISTS(SELECT 1 FROM tenant_people_account_changes c WHERE c.tenant_id=s.tenant_id AND c.user_id=s.user_id
          AND c.kind='ENABLE_ACCOUNT' AND c.state='SUCCEEDED' AND c.created_at>s.created_at)
      ORDER BY s.id,r.fencing_token DESC NULLS LAST`;
      // #998: skip a command whose readback is UNKNOWN by design because a newer result replaced it — a rename that was successfully renamed again
      // and a re-enable of an account later successfully disabled; a rename superseded by a disable (SUPERSEDED_BY_DISABLE) is still compared to catch a name that Keycloak changed but the app did not
      const accountChanges = await transaction.$queryRaw<AccountChangeRow[]>`
      SELECT DISTINCT ON (c.id) c.id::text AS "operationId",c.kind,c.user_id::text AS "userId",c.identity_id::text AS "identityId",
        c.role,c.payload_digest AS "payloadDigest",c.fencing_token::text AS "fencingToken",c.display_name AS "displayName",
        c.attempted,r.outcome,r.provider_receipt_ref AS "receiptRef"
      FROM tenant_people_account_changes c
      LEFT JOIN tenant_people_account_change_receipts r ON r.tenant_id=c.tenant_id AND r.operation_id=c.id AND r.outcome<>'UNKNOWN'
      WHERE c.tenant_id=${tenantId}::uuid
        AND NOT (c.kind='UPDATE_PROFILE' AND EXISTS(SELECT 1 FROM tenant_people_account_changes later WHERE later.tenant_id=c.tenant_id
          AND later.user_id=c.user_id AND later.kind='UPDATE_PROFILE' AND later.state='SUCCEEDED' AND later.created_at>c.created_at))
        AND NOT (c.kind='ENABLE_ACCOUNT' AND EXISTS(SELECT 1 FROM tenant_people_disables d WHERE d.tenant_id=c.tenant_id
          AND d.user_id=c.user_id AND d.state='SUCCEEDED' AND d.created_at>c.created_at))
      ORDER BY c.id,r.fencing_token DESC NULLS LAST`;
      return {
        bindingEnabled: binding?.enabled === true,
        accountChanges,
        operations,
        steps,
        dispatches,
        preparations,
        disables,
      };
    },
    // the same snapshot for every query so an operation that happens during the read does not become a false result
    { isolationLevel: 'RepeatableRead' },
  );
}

function recorded(outcome: {
  outcome: string;
  receiptRef?: string;
  reasonCode?: string;
}): Recorded {
  return {
    outcome: outcome.outcome,
    receiptRef: outcome.receiptRef ?? null,
    ...(outcome.outcome === 'UNKNOWN' && outcome.reasonCode
      ? { reasonCode: outcome.reasonCode }
      : {}),
  };
}

function compare(
  application: Recorded | null,
  provider: Recorded,
): PeopleIdentityMismatch['reason'] | null {
  // an UNKNOWN with a reasonCode means the provider answered that the data does not match, not "no receipt"
  if (provider.outcome === 'UNKNOWN')
    return application || provider.reasonCode ? 'PROVIDER_UNREADABLE' : null;
  if (!application) return 'UNRECORDED_PROVIDER_RECEIPT';
  return application.outcome === provider.outcome && application.receiptRef === provider.receiptRef
    ? null
    : 'RECEIPT_MISMATCH';
}

export async function collectTenantPeopleIdentityEvidence(
  database: PrismaClient,
  source: PeopleIdentityEvidenceSource,
) {
  const { tenantId } = source;
  const readiness = await source.readReadiness();
  const application = await readApplication(database, tenantId);
  const mismatches: PeopleIdentityMismatch[] = [];
  const counts = {
    operations: 0,
    steps: 0,
    invitations: 0,
    preparations: 0,
    disables: 0,
    accountChanges: 0,
  };
  if (!application.bindingEnabled)
    mismatches.push({
      kind: 'BINDING',
      operationId: null,
      reason: 'WORKER_BINDING_DISABLED',
      application: null,
      provider: null,
    });
  const commands = new Map<string, PeopleWorkerClaim['command'] | null>();
  for (const operation of application.operations) {
    const payload = operation.payload;
    let command: PeopleWorkerClaim['command'] | null = null;
    try {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const { infrastructure: _infrastructure, ...request } = Object.fromEntries(
          Object.entries(payload),
        );
        const normalized = normalizePeopleCreate({ ...request, commandId: operation.commandId });
        if (
          digest([tenantId, operation.actorId, peopleCreateDigest(normalized)]) ===
          operation.payloadDigest
        )
          command = normalized;
      }
    } catch {
      command = null;
    }
    commands.set(operation.operationId, command);
    counts.operations++;
    if (!command) {
      mismatches.push({
        kind: 'STEP',
        operationId: operation.operationId,
        reason: 'PAYLOAD_CORRUPTED',
        application: null,
        provider: null,
      });
      continue;
    }
    for (const step of PEOPLE_STEPS) {
      const receipt = application.steps.find(
        (row) => row.operationId === operation.operationId && row.step === step,
      );
      const local = receipt ? { outcome: receipt.outcome, receiptRef: receipt.receiptRef } : null;
      const provider = recorded(
        await source.readStep({
          tenantId,
          operationId: operation.operationId,
          userId: operation.userId,
          correlationId: operation.correlationId,
          payloadDigest: operation.payloadDigest,
          fencingToken: '0',
          owner: OWNER,
          step,
          reconcileOnly: true,
          command,
        }),
      );
      counts.steps++;
      const reason = compare(local, provider);
      if (reason)
        mismatches.push({
          kind: 'STEP',
          operationId: operation.operationId,
          step,
          reason,
          application: local,
          provider,
        });
    }
  }
  for (const dispatch of application.dispatches) {
    const operation = application.operations.find(
      (row) => row.operationId === dispatch.operationId,
    );
    const command = commands.get(dispatch.operationId);
    counts.invitations++;
    const local = dispatch.outcome
      ? { outcome: dispatch.outcome, receiptRef: dispatch.receiptRef }
      : null;
    if (!operation || !command) {
      mismatches.push({
        kind: 'INVITATION',
        operationId: dispatch.operationId,
        generation: dispatch.generation,
        reason: 'PAYLOAD_CORRUPTED',
        application: local,
        provider: null,
      });
      continue;
    }
    const outcome = await source.readInvitation({
      tenantId,
      operationId: dispatch.operationId,
      userId: dispatch.userId,
      generation: dispatch.generation,
      providerAttemptRef: dispatch.providerAttemptRef,
      payloadDigest: operation.payloadDigest,
      fencingToken: dispatch.fencingToken,
      leaseOwner: dispatch.leaseOwner,
      leaseExpiresAt: NEVER,
      command,
    });
    const provider = recorded(outcome);
    // a dispatch with no receipt on either side is an unclear result, not consistency
    const reason =
      !local && provider.outcome === 'UNKNOWN' ? 'PROVIDER_UNREADABLE' : compare(local, provider);
    if (reason)
      mismatches.push({
        kind: 'INVITATION',
        operationId: dispatch.operationId,
        generation: dispatch.generation,
        reason,
        application: local,
        provider,
      });
    // a dispatch of generation ≥2 must have a proof in the DB and the not-before that Keycloak actually sent must match that proof
    const prepared = application.preparations.find(
      (row) => row.providerAttemptRef === dispatch.providerAttemptRef,
    );
    if (prepared && outcome.outcome !== 'UNKNOWN') {
      counts.preparations++;
      const proof = prepared.intentRef ? prepared.notBeforeEpoch : null;
      const sent = outcome.notBeforeEpoch === null ? null : String(outcome.notBeforeEpoch);
      if (proof === null || proof !== sent)
        mismatches.push({
          kind: 'PREPARATION',
          operationId: dispatch.operationId,
          generation: dispatch.generation,
          reason: 'RECEIPT_MISMATCH',
          application: proof === null ? null : { outcome: 'INTENT', receiptRef: proof },
          provider: { outcome: outcome.outcome, receiptRef: sent },
        });
    }
  }
  for (const preparation of application.preparations) {
    // a preparation that already has a dispatch compares not-before against the dispatch GET result above, which need not be the current fence
    // the intent GET rejects a generation that was already superseded (GENERATION_FENCE_CONFLICT), so it reads only an intent with no dispatch yet
    if (
      application.dispatches.some(
        (dispatch) => dispatch.providerAttemptRef === preparation.providerAttemptRef,
      )
    )
      continue;
    const operation = application.operations.find(
      (row) => row.operationId === preparation.operationId,
    );
    const command = commands.get(preparation.operationId);
    counts.preparations++;
    const local = preparation.intentRef
      ? {
          outcome: 'INTENT',
          receiptRef: `${preparation.intentRef}:${preparation.notBeforeEpoch}`,
        }
      : null;
    if (!operation || !command) {
      mismatches.push({
        kind: 'PREPARATION',
        operationId: preparation.operationId,
        generation: preparation.generation,
        reason: 'PAYLOAD_CORRUPTED',
        application: local,
        provider: null,
      });
      continue;
    }
    const result = await source.readPreparation({
      tenantId,
      operationId: preparation.operationId,
      userId: preparation.userId,
      generation: preparation.generation,
      providerAttemptRef: preparation.providerAttemptRef,
      payloadDigest: operation.payloadDigest,
      fencingToken: preparation.fencingToken,
      leaseOwner: preparation.leaseOwner,
      leaseExpiresAt: NEVER,
      command,
    });
    // the Keycloak-side intent already set the not-before fence for the previous generation's link even without a dispatch, so a matching proof is required
    const provider: Recorded =
      result.outcome === 'INTENT'
        ? { outcome: 'INTENT', receiptRef: `${result.intentRef}:${result.notBeforeEpoch}` }
        : { outcome: 'UNKNOWN', receiptRef: null };
    const reason = compare(local, provider);
    if (reason)
      mismatches.push({
        kind: 'PREPARATION',
        operationId: preparation.operationId,
        generation: preparation.generation,
        reason,
        application: local,
        provider,
      });
  }
  for (const disable of application.disables) {
    if (!disable.attempted && !disable.outcome) continue;
    counts.disables++;
    const local = disable.outcome
      ? { outcome: disable.outcome, receiptRef: disable.receiptRef }
      : null;
    const provider = recorded(
      await source.readDisable({
        tenantId,
        operationId: disable.operationId,
        userId: disable.userId,
        identityId: disable.identityId,
        payloadDigest: disable.payloadDigest,
        fencingToken: disable.fencingToken,
        role: disable.role,
        adminCandidates: [],
        reconcileOnly: true,
      }),
    );
    const reason =
      !local && provider.outcome === 'UNKNOWN' ? 'PROVIDER_UNREADABLE' : compare(local, provider);
    if (reason)
      mismatches.push({
        kind: 'DISABLE',
        operationId: disable.operationId,
        reason,
        application: local,
        provider,
      });
  }
  for (const change of application.accountChanges) {
    if (!change.attempted && !change.outcome) continue;
    counts.accountChanges++;
    const local = change.outcome
      ? { outcome: change.outcome, receiptRef: change.receiptRef }
      : null;
    const provider = recorded(
      source.readAccountChange
        ? await source.readAccountChange({
            step: change.kind,
            tenantId,
            operationId: change.operationId,
            userId: change.userId,
            identityId: change.identityId,
            payloadDigest: change.payloadDigest,
            fencingToken: change.fencingToken,
            role: change.role,
            displayName: change.kind === 'UPDATE_PROFILE' ? change.displayName : null,
            reconcileOnly: true,
          })
        : { outcome: 'UNKNOWN' },
    );
    const reason =
      !local && provider.outcome === 'UNKNOWN' ? 'PROVIDER_UNREADABLE' : compare(local, provider);
    if (reason)
      mismatches.push({
        kind: 'ACCOUNT_CHANGE',
        operationId: change.operationId,
        reason,
        application: local,
        provider,
      });
  }
  const requestFailures = source.requestFailures();
  const readinessOk =
    !!readiness &&
    readiness.ready === true &&
    readiness.version === 1 &&
    readiness.tenantId === tenantId &&
    (source.requiredReadiness ?? []).every((field) => readiness[field] === true);
  return {
    tenantId,
    issuer: source.issuer,
    clientId: source.clientId,
    clientSecretSha256: sha256(source.clientSecret),
    readiness,
    counts,
    requestFailures,
    mismatches,
    status:
      readinessOk && requestFailures === 0 && mismatches.length === 0
        ? 'CONSISTENT'
        : 'INCONSISTENT',
  } as const;
}

export async function collectPeopleIdentityEvidence(
  database: PrismaClient,
  sources: readonly PeopleIdentityEvidenceSource[],
) {
  if (sources.length === 0) throw new Error('PEOPLE_BINDINGS_REQUIRED');
  const tenants = [];
  for (const source of sources)
    tenants.push(await collectTenantPeopleIdentityEvidence(database, source));
  const body = { tenants };
  return {
    schema: 'UatPeopleIdentityEvidenceV1' as const,
    observedAt: new Date().toISOString(),
    status: tenants.every((tenant) => tenant.status === 'CONSISTENT')
      ? 'CONSISTENT'
      : 'INCONSISTENT',
    evidenceSha256: sha256(JSON.stringify(body)),
    ...body,
    rollbackCertified: false as const,
  };
}
