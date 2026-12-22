import { type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { VoiceRolloutControlPlane } from '@d-contact/delivery';

/**
 * #1359: operator control of the Voice Delivery Gate on UAT Solo only, so D-Phone click-to-call can dial the
 * sandbox customer numbers (SIP_TEST_CUSTOMERS). FreeSWITCH answers those numbers itself (loopback), so nothing here
 * can reach a trunk. Every command is idempotent; `on` re-run extends the allowlist, `off` flips the technical switch.
 */
export const SOLO_NODE_ID = 'fs-solo';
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
  const tenant = await database.tenant.findUnique({
    where: { id: tenantId },
    select: { slug: true, lifecycleStatus: true },
  });
  if (!tenant || tenant.lifecycleStatus !== 'ACTIVE') throw new Error('SOLO_TENANT_REQUIRED');
  const scope = { tenantId, telephonyNodeId: nodeId };
  const current = await withTenantDatabaseTransaction(database, tenantId, (transaction) =>
    transaction.dlVoiceScopeGate.findFirst({ where: scope }),
  );
  if (command === 'status')
    return {
      tenantId,
      nodeId,
      businessState: current?.businessState ?? 'ABSENT',
      technicalSwitchOn: current?.technicalSwitchOn ?? false,
      killed: current?.killed ?? false,
      runtimeEnabled: environment.runtimeEnabled,
    };
  if (command === 'off') {
    if (current) await control.setTechnicalSwitch(scope, false, actorRef!, now);
    return { tenantId, nodeId, status: 'DISABLED' };
  }
  // `on`: the sandbox only; a killed or pilot scope is never touched from here
  if (current?.killed || current?.businessState === 'CAPPED_PILOT')
    throw new Error('SOLO_SANDBOX_SCOPE_REQUIRED');
  if (environment.voiceTargetDialTemplate?.trim()) throw new Error('SOLO_DIAL_TEMPLATE_FORBIDDEN');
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
  await control.setTechnicalSwitch(scope, false, actorRef!, now);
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
  await control.setTechnicalSwitch(scope, true, actorRef!, now);
  return {
    tenantId,
    nodeId,
    status: 'SANDBOX_ENABLED',
    agents: agents.length,
    targets: targets.length,
    allowlistHours: hours,
    runtimeEnabled: environment.runtimeEnabled,
  };
}
