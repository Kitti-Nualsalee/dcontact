import { randomUUID } from 'node:crypto';
import { type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { VoiceRolloutControlPlane } from '@d-contact/delivery';

/**
 * #1359: operator control of the Voice Delivery Gate on UAT Solo only, so D-Phone click-to-call can dial the
 * sandbox customer numbers (SIP_TEST_CUSTOMERS). FreeSWITCH answers those numbers itself (loopback), so nothing here
 * can reach a trunk. Every command is idempotent; `on` re-run extends the allowlist, `off` flips the technical switch.
 */
export const SOLO_NODE_ID = 'fs-solo';
const DEFAULT_SIP_DOMAIN = 'dcontact.local';
const DEFAULT_ALLOWLIST_HOURS = 24;
const MAX_ALLOWLIST_HOURS = 168;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SANDBOX_NUMBER = /^1[0-9]{3}$/;
const ACTOR = /^operator:[A-Za-z0-9_-]{1,64}$/;

export interface SoloVoiceControlEnvironment {
  tenantId: string;
  nodeId: string;
  nodeEnv?: string;
  /** `SIP_TEST_CUSTOMERS`, e.g. `1990:answer,1991:noanswer,1992:busy` */
  testCustomers?: string;
  /** `FREESWITCH_VOICE_TARGET_DIAL_TEMPLATE`: any value could route the customer leg past the loopback sandbox */
  voiceTargetDialTemplate?: string;
  /** `FREESWITCH_AGENT_DIAL_TEMPLATE`: the customer leg falls back to it */
  agentDialTemplate?: string;
  /** `FREESWITCH_SIP_DOMAIN`, the one domain Telephony dials with */
  sipDomain?: string;
  runtimeEnabled: boolean;
}

/** the sandbox numbers FreeSWITCH answers by itself; anything else is refused */
export function parseSoloTestNumbers(value: string | undefined): string[] {
  const numbers = (value ?? '')
    .split(',')
    .map((entry) => entry.trim().split(':')[0] ?? '')
    .filter(Boolean);
  if (numbers.length === 0 || numbers.some((number) => !SANDBOX_NUMBER.test(number))) {
    throw new Error('SOLO_VOICE_TEST_CUSTOMERS_REQUIRED');
  }
  return [...new Set(numbers)];
}

export async function runSoloVoiceControl(
  database: PrismaClient,
  args: string[],
  environment: SoloVoiceControlEnvironment,
  control = new VoiceRolloutControlPlane(database),
  now = new Date(),
) {
  const { tenantId, nodeId } = environment;
  if (!uuid.test(tenantId) || nodeId !== SOLO_NODE_ID || environment.nodeEnv === 'production')
    throw new Error('SOLO_SCOPE_REQUIRED');
  const [command, actorRef, hoursText] = args;
  const mutating = command === 'on' || command === 'off';
  if (
    !['status', 'on', 'off'].includes(command ?? '') ||
    args.length > (command === 'on' ? 3 : mutating ? 2 : 1) ||
    (mutating && !ACTOR.test(actorRef ?? '')) ||
    (hoursText !== undefined && !/^[0-9]{1,3}$/.test(hoursText))
  )
    throw new Error('SOLO_VOICE_CONTROL_ARGUMENTS_INVALID');
  const hours = hoursText === undefined ? DEFAULT_ALLOWLIST_HOURS : Number(hoursText);
  if (hours < 1 || hours > MAX_ALLOWLIST_HOURS)
    throw new Error('SOLO_VOICE_CONTROL_ARGUMENTS_INVALID');
  const scope = { tenantId, telephonyNodeId: nodeId };
  const current = await withTenantDatabaseTransaction(database, tenantId, (transaction) =>
    transaction.dlVoiceScopeGate.findFirst({ where: scope }),
  );
  if (command === 'status') {
    const active = current
      ? await withTenantDatabaseTransaction(database, tenantId, (transaction) =>
          transaction.dlVoiceAllowlistEntry.findMany({
            where: { tenantId, gateId: current.id, revokedAt: null, validUntil: { gt: now } },
            select: { validUntil: true },
          }),
        )
      : [];
    return {
      tenantId,
      nodeId,
      businessState: current?.businessState ?? 'ABSENT',
      technicalSwitchOn: current?.technicalSwitchOn ?? false,
      killed: current?.killed ?? false,
      allowlistEntries: active.length,
      allowlistExpiresAt:
        active.length > 0
          ? new Date(Math.max(...active.map((entry) => entry.validUntil.getTime()))).toISOString()
          : null,
      runtimeEnabled: environment.runtimeEnabled,
    };
  }
  // `off` and the start of `on` close the gate first, before any other check, so an unsafe environment
  // can never leave an already open scope open
  if (current) await control.setTechnicalSwitch(scope, false, actorRef!, now);
  if (command === 'off') return { tenantId, nodeId, status: 'DISABLED' };
  // `on`: the sandbox only; a killed or pilot scope is never touched from here
  const tenant = await database.tenant.findUnique({
    where: { id: tenantId },
    select: { lifecycleStatus: true, sipDomain: true },
  });
  if (!tenant || tenant.lifecycleStatus !== 'ACTIVE') throw new Error('SOLO_TENANT_REQUIRED');
  // Telephony dials every tenant with the one FREESWITCH_SIP_DOMAIN; another domain could ring a device of another tenant
  if (tenant.sipDomain !== (environment.sipDomain?.trim() || DEFAULT_SIP_DOMAIN))
    throw new Error('SOLO_SIP_DOMAIN_MISMATCH');
  if (current?.killed || current?.businessState === 'CAPPED_PILOT')
    throw new Error('SOLO_SANDBOX_SCOPE_REQUIRED');
  if (environment.voiceTargetDialTemplate?.trim() || environment.agentDialTemplate?.trim())
    throw new Error('SOLO_DIAL_TEMPLATE_FORBIDDEN');
  const numbers = parseSoloTestNumbers(environment.testCustomers);
  const { agents, targets } = await withTenantDatabaseTransaction(
    database,
    tenantId,
    async (transaction) => {
      const identities: Array<{ id: string; value: string }> = [];
      for (const value of numbers) {
        const found = await transaction.contactIdentity.findFirst({
          where: { tenantId, type: 'PHONE', value },
          select: { id: true, value: true },
        });
        if (found) {
          identities.push(found);
          continue;
        }
        const contact = await transaction.contact.create({
          data: {
            tenantId,
            displayName: `Solo sandbox customer ${value}`,
            identities: { create: { tenantId, type: 'PHONE', value } },
          },
          select: { identities: { select: { id: true, value: true } } },
        });
        identities.push(...contact.identities);
      }
      const users = await transaction.user.findMany({
        where: { tenantId, role: 'AGENT', isActive: true, extension: { not: null } },
        select: { id: true, extension: true },
      });
      return {
        agents: users.filter(
          (user) => SANDBOX_NUMBER.test(user.extension ?? '') && !numbers.includes(user.extension!),
        ),
        targets: identities,
      };
    },
  );
  if (agents.length === 0) throw new Error('SOLO_AGENT_REQUIRED');
  let gate = await control.ensureScope(scope);
  if (gate.businessState === 'DISABLED')
    gate = await control.advanceState(scope, 'DRY_RUN', actorRef!, now);
  if (gate.businessState === 'DRY_RUN')
    gate = await control.advanceState(scope, 'SANDBOX', actorRef!, now);
  if (gate.businessState !== 'SANDBOX') throw new Error('SOLO_SANDBOX_SCOPE_REQUIRED');
  await control.configureCaps(
    scope,
    { tenantPerMinute: 6, tenantPerDay: 200, agentPerMinute: 3, agentPerDay: 100 },
    actorRef!,
    now,
  );
  // the version after our last own change; a concurrent `off` bumps it and then wins over the final switch-on
  const closed = await control.setTechnicalSwitch(scope, false, actorRef!, now);
  const validUntil = new Date(now.getTime() + hours * 3_600_000);
  for (const agent of agents)
    for (const target of targets)
      await control.allow({
        ...scope,
        agentUserId: agent.id,
        targetIdentityId: target.id,
        validFrom: now,
        validUntil,
        actorRef: actorRef!,
      });
  // entries of numbers or agents that are no longer eligible stop working now
  const keep = new Set(
    agents.flatMap((agent) => targets.map((target) => `${agent.id}:${target.id}`)),
  );
  const revoked = await withTenantDatabaseTransaction(database, tenantId, async (transaction) => {
    const entries = await transaction.dlVoiceAllowlistEntry.findMany({
      where: { tenantId, gateId: closed.id, revokedAt: null },
      select: { id: true, agentUserId: true, targetIdentityId: true },
    });
    const stale = entries
      .filter((entry) => !keep.has(`${entry.agentUserId}:${entry.targetIdentityId}`))
      .map((entry) => entry.id);
    if (stale.length > 0)
      await transaction.dlVoiceAllowlistEntry.updateMany({
        where: { tenantId, id: { in: stale } },
        data: { revokedAt: now },
      });
    return stale.length;
  });
  // conditional on the version: if `off` ran meanwhile, nothing is enabled
  const enabled = await withTenantDatabaseTransaction(database, tenantId, async (transaction) => {
    const result = await transaction.dlVoiceScopeGate.updateMany({
      where: { tenantId, id: closed.id, version: closed.version, killed: false },
      data: { technicalSwitchOn: true, version: { increment: 1 } },
    });
    if (result.count === 1)
      await transaction.dlVoiceAuditEvent.createMany({
        data: [
          {
            id: randomUUID(),
            tenantId,
            eventId: `switch:${closed.id}:${closed.version + 1}`,
            code: 'VOICE_SWITCH_ENABLED',
            actorRef: actorRef!,
            subjectId: closed.id,
            occurredAt: now,
          },
        ],
        skipDuplicates: true,
      });
    return result.count === 1;
  });
  if (!enabled) throw new Error('SOLO_SWITCH_CHANGED_DURING_ON');
  return {
    tenantId,
    nodeId,
    status: 'SANDBOX_ENABLED',
    agents: agents.length,
    targets: targets.length,
    allowlistHours: hours,
    revoked,
    runtimeEnabled: environment.runtimeEnabled,
  };
}
