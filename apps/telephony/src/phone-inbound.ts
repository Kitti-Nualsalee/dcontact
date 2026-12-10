/**
 * #1112 Phone step 3 (ADR-040 section 4): a call to a Phone number rings the user the number is assigned to.
 *
 * - the voice edge maps the number to the tenant and a route code 3000-3999; FreeSWITCH parks the call in the
 *   tenant's domain with `dcontact_phone_inbound=true` (dialplan/pstn.xml), so only a call from the edge gets here
 * - the route code is looked up in the tenant's `phone_inbound_routes` (RLS); an unknown code is refused
 * - customer work comes first (owner decision 3): a user who is ready for, offered, on or wrapping up customer work,
 *   or already on a Phone call, does not ring; the caller hears busy and the user sees a missed call
 * - one `phone_calls` row per caller channel (unique index), so a repeated park event cannot ring the user twice
 * - the user's devices ring with `&park()`; when one answers, the outcome recorder answers the caller and bridges
 *   (`PhoneCallOutcomes`). Both legs carry `dcontact_phone_call_id`: no interaction, queue or recording
 */
import { randomUUID } from 'node:crypto';
import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { AGENT_RINGBACK, type ManagedVoiceEslTransport } from './managed-voice-adapter.js';

export const PHONE_INBOUND_VARIABLE = 'variable_dcontact_phone_inbound' as const;
const ROUTE_CODE = /^3[0-9]{3}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIP_DOMAIN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const EXTENSION = /^[0-9]{4,6}$/;
const JOB_UUID = /Job-UUID:\s*([0-9a-f-]{36})/i;
/** how long the user's devices ring before the call is missed */
export const PHONE_INBOUND_RING_SECONDS = 30;

export interface PhoneInboundPark {
  callerUuid: string;
  routeCode: string;
  sipDomain: string;
  /** the caller's number as the trunk sent it */
  callerNumber: string | undefined;
}

/** the park of a call FreeSWITCH took on a Phone number; anything else is undefined */
export function phoneInboundPark(event: Record<string, unknown>): PhoneInboundPark | undefined {
  if (event['Event-Name'] !== 'CHANNEL_CREATE' || event[PHONE_INBOUND_VARIABLE] !== 'true')
    return undefined;
  const callerUuid = event['Unique-ID'];
  const routeCode = event['Caller-Destination-Number'];
  const sipDomain = event.variable_domain_name;
  if (typeof callerUuid !== 'string' || !UUID.test(callerUuid)) return undefined;
  if (typeof routeCode !== 'string' || !ROUTE_CODE.test(routeCode)) return undefined;
  if (typeof sipDomain !== 'string' || !SIP_DOMAIN.test(sipDomain.toLowerCase())) return undefined;
  const caller = event['Caller-Caller-ID-Number'];
  return {
    callerUuid,
    routeCode,
    sipDomain: sipDomain.toLowerCase(),
    callerNumber: typeof caller === 'string' ? caller : undefined,
  };
}

/**
 * The caller's number in E.164, as the history keeps it; undefined when it is withheld or not a phone number.
 * A Thai national number (`0` + 8-9 digits) and `66...` without the plus are Thai numbers
 */
export function callerE164(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const digits = value.trim();
  let number: string | undefined;
  if (/^\+[1-9][0-9]{7,14}$/.test(digits)) number = digits;
  else if (/^0[1-9][0-9]{7,8}$/.test(digits)) number = `+66${digits.slice(1)}`;
  else if (/^66[1-9][0-9]{7,8}$/.test(digits)) number = `+${digits}`;
  return number;
}

/** customer-work states in which the user must not ring for a Phone call (owner decision 3) */
export const CUSTOMER_WORK_STATES: readonly string[] = ['AVAILABLE', 'RESERVED', 'BUSY', 'ACW'];

export type PhoneInboundDecision =
  | { ring: true; userId: string; extension: string }
  | {
      ring: false;
      /** no assignment: the caller is refused and nobody sees the call */
      reason: 'NO_ROUTE';
    }
  | {
      ring: false;
      /** the user sees a missed call */
      reason: 'PHONE_NOT_AVAILABLE' | 'DEVICE_NOT_AVAILABLE' | 'BUSY';
      userId: string;
      extension: string | null;
    };

/** what to do with a call, from what the database says about the route and the user */
export function decidePhoneInbound(input: {
  route: { userId: string; extension: string | null; active: boolean } | undefined;
  phoneEnabled: boolean;
  agentState: string | undefined;
  customerWork: boolean;
  phoneCallLive: boolean;
}): PhoneInboundDecision {
  const { route } = input;
  if (!route) return { ring: false, reason: 'NO_ROUTE' };
  const user = { userId: route.userId, extension: route.extension };
  if (!input.phoneEnabled || !route.active)
    return { ring: false, reason: 'PHONE_NOT_AVAILABLE', ...user };
  if (!route.extension || !EXTENSION.test(route.extension))
    return { ring: false, reason: 'DEVICE_NOT_AVAILABLE', ...user };
  if (
    input.phoneCallLive ||
    input.customerWork ||
    (input.agentState !== undefined && CUSTOMER_WORK_STATES.includes(input.agentState))
  )
    return { ring: false, reason: 'BUSY', ...user };
  return { ring: true, userId: route.userId, extension: route.extension };
}

/** FreeSWITCH hangup cause the caller gets when the user does not ring */
export function refusalCause(reason: Exclude<PhoneInboundDecision, { ring: true }>['reason']) {
  switch (reason) {
    case 'NO_ROUTE':
      return 'UNALLOCATED_NUMBER';
    case 'BUSY':
      return 'USER_BUSY';
    default:
      return 'TEMPORARY_FAILURE';
  }
}

/** the `bgapi originate` that rings the user's devices; the caller is bridged when one answers */
export function phoneInboundOriginateCommand(input: {
  callId: string;
  tenantId: string;
  nodeId: string;
  extension: string;
  sipDomain: string;
  deviceLegUuid: string;
  /** what the user's device shows */
  callerNumber: string | undefined;
}): string {
  const shown = input.callerNumber && /^\+?[0-9]{3,16}$/.test(input.callerNumber);
  const variables = {
    origination_uuid: input.deviceLegUuid,
    origination_caller_id_number: shown ? input.callerNumber! : 'anonymous',
    origination_caller_id_name: 'Phone',
    dcontact_tenant_id: input.tenantId,
    dcontact_node_id: input.nodeId,
    dcontact_phone_call_id: input.callId,
    domain_name: input.sipDomain,
    originate_timeout: String(PHONE_INBOUND_RING_SECONDS),
    hangup_after_bridge: 'true',
    ringback: AGENT_RINGBACK,
  };
  return `bgapi originate {${Object.entries(variables)
    .map(([name, value]) => `${name}=${value}`)
    .join(',')}}user/${input.extension}@${input.sipDomain} &park()`;
}

export interface PhoneInboundOptions {
  database: PrismaClient;
  esl: ManagedVoiceEslTransport;
  nodeId: string;
  /** the tenant whose SIP domain this is; undefined when it is not one of ours */
  tenantBySipDomain(sipDomain: string): Promise<string | undefined>;
  log?: (message: string, detail?: unknown) => void;
}

export class PhoneInbound {
  private readonly log: (message: string, detail?: unknown) => void;
  /** Job-UUID of an originate -> its call, until FreeSWITCH reports the result */
  private readonly jobs = new Map<string, { tenantId: string; callId: string }>();

  constructor(private readonly options: PhoneInboundOptions) {
    this.log =
      options.log ?? ((message, detail) => console.error(`[telephony] ${message}`, detail));
  }

  /** the call of an originate this node sent, once; undefined for any other job */
  takeJob(jobUuid: string): { tenantId: string; callId: string } | undefined {
    const job = this.jobs.get(jobUuid);
    if (job) this.jobs.delete(jobUuid);
    return job;
  }

  /** handles a parked Phone call: rings the user, or refuses the caller */
  async park(park: PhoneInboundPark): Promise<void> {
    const tenantId = await this.options.tenantBySipDomain(park.sipDomain);
    if (!tenantId) {
      await this.refuse(park.callerUuid, 'UNALLOCATED_NUMBER');
      return;
    }
    const callId = randomUUID();
    const deviceLegUuid = randomUUID();
    const destination = callerE164(park.callerNumber) ?? null;
    const outcome = await withTenantDatabaseTransaction(
      this.options.database,
      tenantId,
      async (transaction) => {
        const [route] = await transaction.$queryRaw<
          { userId: string; extension: string | null; active: boolean }[]
        >`
          SELECT r.user_id::text AS "userId", u.extension, (r.enabled AND u.is_active) AS active
          FROM phone_inbound_routes r
          JOIN users u ON u.tenant_id = r.tenant_id AND u.id = r.user_id
          WHERE r.tenant_id = ${tenantId}::uuid AND r.route_code = ${park.routeCode}`;
        if (!route)
          return { decision: { ring: false, reason: 'NO_ROUTE' } as PhoneInboundDecision };
        // one decision at a time per user, so two calls cannot both find the user free
        await transaction.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${`phone:${tenantId}:${route.userId}`}, 0))`;
        const [state] = await transaction.$queryRaw<
          {
            phoneEnabled: boolean;
            agentState: string | null;
            customerWork: boolean;
            phoneCallLive: boolean;
          }[]
        >`
          SELECT
            coalesce((SELECT (b.entitlements ->> 'module_phone') = 'true' FROM tenant_plan_bindings b
                      WHERE b.tenant_id = ${tenantId}::uuid), false) AS "phoneEnabled",
            (SELECT s.state::text FROM agent_state_logs s
             WHERE s.tenant_id = ${tenantId}::uuid AND s.user_id = ${route.userId}::uuid
             ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS "agentState",
            EXISTS (SELECT 1 FROM interactions i
                    WHERE i.tenant_id = ${tenantId}::uuid AND i.agent_id = ${route.userId}::uuid
                      AND i.state IN ('ASSIGNED', 'ACTIVE', 'WRAPUP')) AS "customerWork",
            EXISTS (SELECT 1 FROM phone_calls p
                    WHERE p.tenant_id = ${tenantId}::uuid AND p.user_id = ${route.userId}::uuid
                      AND p.status IN ('PENDING', 'DIALING', 'ANSWERED')) AS "phoneCallLive"`;
        const decision = decidePhoneInbound({
          route,
          phoneEnabled: state.phoneEnabled,
          agentState: state.agentState ?? undefined,
          customerWork: state.customerWork,
          phoneCallLive: state.phoneCallLive,
        });
        if (decision.ring === false && decision.reason === 'NO_ROUTE') return { decision };
        const inserted = await transaction.$executeRaw`
          INSERT INTO phone_calls (tenant_id, id, user_id, direction, route_code, destination, extension,
            status, telephony_node_id, device_leg_uuid, remote_leg_uuid, failure_reason, expires_at,
            dispatched_at)
          VALUES (${tenantId}::uuid, ${callId}::uuid, ${decision.userId}::uuid, 'INBOUND', ${park.routeCode},
            ${destination}, ${decision.extension && EXTENSION.test(decision.extension) ? decision.extension : null},
            ${decision.ring ? 'DIALING' : 'FAILED'}, ${this.options.nodeId}, ${deviceLegUuid}::uuid,
            ${park.callerUuid}::uuid, ${decision.ring ? null : decision.reason},
            clock_timestamp() + interval '60 seconds', clock_timestamp())
          ON CONFLICT (tenant_id, remote_leg_uuid) WHERE direction = 'INBOUND' DO NOTHING`;
        return { decision, repeated: inserted === 0 };
      },
    );
    const { decision } = outcome;
    if ('repeated' in outcome && outcome.repeated) return;
    if (!decision.ring) {
      this.log('phone inbound call not rung', {
        routeCode: park.routeCode,
        reason: decision.reason,
      });
      await this.refuse(park.callerUuid, refusalCause(decision.reason));
      return;
    }
    try {
      // the caller's own events now belong to the Phone call, not to customer-call routing
      await this.accepted(
        `api uuid_setvar_multi ${park.callerUuid} dcontact_phone_call_id=${callId};` +
          `dcontact_tenant_id=${tenantId};dcontact_node_id=${this.options.nodeId};hangup_after_bridge=true`,
      );
      const reply = await this.options.esl.request(
        phoneInboundOriginateCommand({
          callId,
          tenantId,
          nodeId: this.options.nodeId,
          extension: decision.extension,
          sipDomain: park.sipDomain,
          deviceLegUuid,
          callerNumber: park.callerNumber,
        }),
      );
      if (!reply.startsWith('+OK')) throw new Error('PHONE_INBOUND_ORIGINATE_REJECTED');
      const jobUuid = JOB_UUID.exec(reply)?.[1];
      if (jobUuid) {
        if (this.jobs.size >= 1000) this.jobs.delete(this.jobs.keys().next().value!);
        this.jobs.set(jobUuid, { tenantId, callId });
      }
    } catch (error) {
      this.log('phone inbound call not rung', {
        callId,
        error: error instanceof Error ? error.message : String(error),
      });
      await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (transaction) =>
          transaction.$executeRaw`
          UPDATE phone_calls SET status = 'FAILED', failure_reason = 'ORIGINATE_REJECTED'
          WHERE tenant_id = ${tenantId}::uuid AND id = ${callId}::uuid AND status = 'DIALING'
            AND device_answered_at IS NULL`,
      ).catch((failure: unknown) => this.log('phone inbound failure not recorded', failure));
      await this.refuse(park.callerUuid, 'TEMPORARY_FAILURE');
    }
  }

  private async refuse(callerUuid: string, cause: string) {
    await this.options.esl
      .request(`api uuid_kill ${callerUuid} ${cause}`)
      .catch((error: unknown) => this.log('phone inbound caller not refused', error));
  }

  private async accepted(command: string) {
    const reply = await this.options.esl.request(command);
    if (!reply.startsWith('+OK')) throw new Error('PHONE_INBOUND_COMMAND_REJECTED');
  }
}
