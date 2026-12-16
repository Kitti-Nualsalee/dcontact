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
import { callerIdNumber } from './freeswitch-normalizer.js';
import type { PhoneWake } from './phone-wake.js';
import { randomUUID } from 'node:crypto';
import {
  lockPhoneVoiceState,
  phoneVoiceBusy,
  withTenantDatabaseTransaction,
  type PrismaClient,
} from '@d-contact/db';
import {
  AGENT_RINGBACK,
  shownCallerNumber,
  type ManagedVoiceEslTransport,
} from './managed-voice-adapter.js';
import { phoneDeviceTargets } from './phone-devices.js';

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

/** an event of a call the dialplan took on a Phone number (dialplan/pstn.xml) */
export function isPhoneInboundCall(event: Record<string, unknown>): boolean {
  return event[PHONE_INBOUND_VARIABLE] === 'true';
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
  return {
    callerUuid,
    routeCode,
    sipDomain: sipDomain.toLowerCase(),
    callerNumber: callerIdNumber(event),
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
  /** customer work or another Phone call holds the user's voice (`phoneVoiceBusy`) */
  voiceBusy: boolean;
}): PhoneInboundDecision {
  const { route } = input;
  if (!route) return { ring: false, reason: 'NO_ROUTE' };
  const user = { userId: route.userId, extension: route.extension };
  if (!input.phoneEnabled || !route.active)
    return { ring: false, reason: 'PHONE_NOT_AVAILABLE', ...user };
  if (!route.extension || !EXTENSION.test(route.extension))
    return { ring: false, reason: 'DEVICE_NOT_AVAILABLE', ...user };
  if (input.voiceBusy) return { ring: false, reason: 'BUSY', ...user };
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
  /** what the user's device shows */
  callerNumber: string | undefined;
}): string {
  const callerNumber = shownCallerNumber(input.callerNumber);
  const variables = {
    origination_caller_id_number: callerNumber,
    // the bridge must not replace a withheld number with what the caller's leg carries
    ...(callerNumber === 'anonymous' ? { ignore_display_updates: 'true' } : {}),
    origination_caller_id_name: 'Phone',
    dcontact_tenant_id: input.tenantId,
    dcontact_node_id: input.nodeId,
    dcontact_phone_call_id: input.callId,
    // #1176: every fork leg (ringing or answered) of this user, unique per tenant domain
    dcontact_phone_target: `${input.extension}@${input.sipDomain}`,
    domain_name: input.sipDomain,
    originate_timeout: String(PHONE_INBOUND_RING_SECONDS),
    hangup_after_bridge: 'true',
    ringback: AGENT_RINGBACK,
  };
  return `bgapi originate {${Object.entries(variables)
    .map(([name, value]) => `${name}=${value}`)
    .join(',')}}${phoneDeviceTargets(input.extension, input.sipDomain)} &park()`;
}

export interface PhoneInboundOptions {
  database: PrismaClient;
  esl: ManagedVoiceEslTransport;
  nodeId: string;
  /** the tenant whose SIP domain this is; undefined when it is not one of ours */
  tenantBySipDomain(sipDomain: string): Promise<string | undefined>;
  /** #1112 (ADR-039 item 6): wakes the user's mobiles in the background first; absent = no push on this node */
  wake?: Pick<PhoneWake, 'wake'>;
  log?: (message: string, detail?: unknown) => void;
}

export class PhoneInbound {
  private readonly log: (message: string, detail?: unknown) => void;
  /** Job-UUID of an originate -> its call, until FreeSWITCH reports the result */
  private readonly jobs = new Map<string, { tenantId: string; callId: string }>();
  /**
   * results of jobs not (yet) known here: the result comes on the event socket and may beat the originate's reply,
   * e.g. a user whose phone is not registered fails at once. Kept briefly, then dropped
   */
  private readonly early = new Map<string, { body: string; at: number }>();
  /** a job result that came before its originate's reply is handed back here */
  onEarlyResult?: (job: { tenantId: string; callId: string }, body: string) => Promise<void>;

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

  /** keeps the result of a job nobody claimed, in case its originate's reply is still on the way */
  rememberResult(jobUuid: string, body: string, now = Date.now()) {
    for (const [id, result] of this.early) if (now - result.at > 10_000) this.early.delete(id);
    if (this.early.size >= 1000) this.early.delete(this.early.keys().next().value!);
    this.early.set(jobUuid, { body, at: now });
  }

  /** handles a parked Phone call: rings the user, or refuses the caller */
  async park(park: PhoneInboundPark): Promise<void> {
    const tenantId = await this.options.tenantBySipDomain(park.sipDomain);
    if (!tenantId) {
      await this.refuse(park.callerUuid, 'UNALLOCATED_NUMBER');
      return;
    }
    const callId = randomUUID();
    // a placeholder: the devices ring as one fork and each leg gets a uuid FreeSWITCH picks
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
        // one decision at a time per user, shared with the API's dialled calls
        const voice = await lockPhoneVoiceState(transaction, tenantId, route.userId);
        const [binding] = await transaction.$queryRaw<{ phoneEnabled: boolean }[]>`
          SELECT (entitlements ->> 'module_phone') = 'true' AS "phoneEnabled"
          FROM tenant_plan_bindings WHERE tenant_id = ${tenantId}::uuid`;
        const decision = decidePhoneInbound({
          route,
          phoneEnabled: binding?.phoneEnabled === true,
          voiceBusy: phoneVoiceBusy(voice),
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
      // the fork is built once: a mobile in the background has to be online before it is sent
      const woken = await this.options.wake
        ?.wake(
          tenantId,
          decision.userId,
          callId,
          async () =>
            (await this.options.esl.request(`api uuid_exists ${park.callerUuid}`)).trim() ===
            'true',
        )
        .catch((error: unknown) => {
          this.log('phone inbound wake failed', error);
          return 'NONE' as const;
        });
      // the caller hung up while the mobile woke: the call already ended, ring nobody
      if (woken === 'GONE') return;
      const reply = await this.options.esl.request(
        phoneInboundOriginateCommand({
          callId,
          tenantId,
          nodeId: this.options.nodeId,
          extension: decision.extension,
          sipDomain: park.sipDomain,
          callerNumber: park.callerNumber,
        }),
      );
      if (!reply.startsWith('+OK')) throw new Error('PHONE_INBOUND_ORIGINATE_REJECTED');
      const jobUuid = JOB_UUID.exec(reply)?.[1];
      if (jobUuid) {
        const early = this.early.get(jobUuid);
        if (early) {
          this.early.delete(jobUuid);
          await this.onEarlyResult?.({ tenantId, callId }, early.body);
        } else {
          if (this.jobs.size >= 1000) this.jobs.delete(this.jobs.keys().next().value!);
          this.jobs.set(jobUuid, { tenantId, callId });
        }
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
      // FreeSWITCH may have taken an originate whose reply was lost: stop any device it rings
      await this.options.esl
        .request(`api hupall NORMAL_CLEARING dcontact_phone_call_id ${callId}`)
        .catch((failure: unknown) => this.log('phone inbound devices not stopped', failure));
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
