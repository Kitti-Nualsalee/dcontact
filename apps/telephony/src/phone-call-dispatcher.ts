/**
 * #1112 Phone (ADR-040 section 4): Telephony places a Phone call only for a `phone_calls` row whose Contact
 * Governance decision allows this very number, is unexpired and was made for the user who asked.
 *
 * - claim is atomic (`FOR UPDATE SKIP LOCKED` + PENDING -> DIALING in one transaction) and committed before
 *   originate, so a row is dialled at most once whatever the number of nodes or retries
 * - the user's device rings first; once answered FreeSWITCH bridges to the number through Kamailio with the
 *   tenant's caller ID (ADR-038), the same route as #1126 callbacks
 * - both legs carry `dcontact_phone_call_id`, so the event pipeline leaves them out of customer-call routing:
 *   no interaction, queue or wrap-up (ADR-040 section 1)
 */
import { createHmac } from 'node:crypto';
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { isOutboundCallerId, outboundNumberDecision } from '@d-contact/shared';
import { AGENT_RINGBACK, type ManagedVoiceEslTransport } from './managed-voice-adapter.js';
import { phoneDeviceTargets } from './phone-devices.js';

/** how long an ALLOW decision stays usable; the same value as Contact Governance's PHONE_DECISION_TTL_MS */
export const PHONE_DECISION_TTL_MS = 60_000;
export const PHONE_CALL_VARIABLE = 'variable_dcontact_phone_call_id' as const;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** the same HMAC Contact Governance keeps in `cg_decision_logs.input_hash` (phoneNumberHash) */
export function phoneNumberHash(key: string, tenantId: string, number: string): string {
  return createHmac('sha256', key).update(`${tenantId}:${number}`).digest('hex');
}

export interface PendingPhoneCall {
  id: string;
  tenantId: string;
  userId: string;
  clientRequestId: string;
  destination: string;
  extension: string;
  deviceLegUuid: string;
  remoteLegUuid: string;
  expiresAt: Date;
  decision: string;
  decisionPurpose: string;
  decisionSource: string;
  decisionActionKey: string;
  decisionInputHash: string | null;
  decidedAt: Date;
}

export type PhoneCallCheck =
  | { ok: true; callerId: string }
  | {
      ok: false;
      reason:
        | 'DECISION_NOT_ALLOWED'
        | 'DECISION_NOT_PHONE'
        | 'DECISION_OTHER_USER'
        | 'DECISION_EXPIRED'
        | 'NUMBER_MISMATCH'
        | 'ROUTE_UNAVAILABLE'
        | 'NUMBER_NOT_ALLOWED'
        | 'DEVICE_INVALID';
    };

/** the tenant SIP domain shape FreeSWITCH accepts in X-DContact-Domain (dialplan/pstn.xml) */
const SIP_DOMAIN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const JOB_UUID = /Job-UUID:\s*([0-9a-f-]{36})/i;

/** every condition Telephony checks again before it rings anything */
export function checkPhoneCall(
  call: PendingPhoneCall,
  context: {
    numberHashKey: string;
    now: Date;
    outbound: { callerId: string; allowedCountryCodes: readonly string[] } | undefined;
  },
): PhoneCallCheck {
  if (call.decision !== 'ALLOW') return { ok: false, reason: 'DECISION_NOT_ALLOWED' };
  if (call.decisionPurpose !== 'PHONE_DIRECT' || call.decisionSource !== 'PHONE')
    return { ok: false, reason: 'DECISION_NOT_PHONE' };
  if (call.decisionActionKey !== `phone:${call.userId}:${call.clientRequestId}`)
    return { ok: false, reason: 'DECISION_OTHER_USER' };
  const now = context.now.getTime();
  if (now > call.expiresAt.getTime() || now - call.decidedAt.getTime() > PHONE_DECISION_TTL_MS)
    return { ok: false, reason: 'DECISION_EXPIRED' };
  if (
    call.decisionInputHash !==
    phoneNumberHash(context.numberHashKey, call.tenantId, call.destination)
  )
    return { ok: false, reason: 'NUMBER_MISMATCH' };
  // settings may have changed since the decision (#1129)
  if (!context.outbound || !isOutboundCallerId(context.outbound.callerId))
    return { ok: false, reason: 'ROUTE_UNAVAILABLE' };
  if (outboundNumberDecision(call.destination, context.outbound.allowedCountryCodes) !== 'ALLOWED')
    return { ok: false, reason: 'NUMBER_NOT_ALLOWED' };
  if (
    !/^[0-9]{4,6}$/.test(call.extension) ||
    !uuid.test(call.deviceLegUuid) ||
    !uuid.test(call.remoteLegUuid)
  )
    return { ok: false, reason: 'DEVICE_INVALID' };
  return { ok: true, callerId: context.outbound.callerId };
}

/** the `bgapi originate` command: the user's device first, then the number via the external route */
export function phoneOriginateCommand(input: {
  call: Pick<PendingPhoneCall, 'id' | 'tenantId' | 'destination' | 'extension' | 'remoteLegUuid'>;
  callerId: string;
  sipDomain: string;
  dialTemplate: string;
  nodeId: string;
}): string {
  const { call, callerId, sipDomain } = input;
  // no origination_uuid: the user's devices ring as one fork and one uuid would ring only the first device
  const deviceLeg = {
    // the user's device shows the number being dialled
    origination_caller_id_number: call.destination,
    origination_caller_id_name: 'Phone',
    dcontact_tenant_id: call.tenantId,
    dcontact_node_id: input.nodeId,
    dcontact_phone_call_id: call.id,
    // #1176: every fork leg (ringing or answered) of this user, unique per tenant domain
    dcontact_phone_target: `${call.extension}@${sipDomain}`,
    domain_name: sipDomain,
    originate_timeout: '30',
    hangup_after_bridge: 'true',
    ringback: AGENT_RINGBACK,
    instant_ringback: 'true',
  };
  const remoteLeg = {
    origination_uuid: call.remoteLegUuid,
    // the person called sees the tenant's number, never the user's extension
    origination_caller_id_number: callerId,
    origination_caller_id_name: callerId,
    dcontact_tenant_id: call.tenantId,
    dcontact_node_id: input.nodeId,
    dcontact_phone_call_id: call.id,
    domain_name: sipDomain,
    call_timeout: '30',
    absolute_codec_string: '^^:PCMU:PCMA',
    // Kamailio takes the tenant from this header and removes it before the trunk
    'sip_h_X-DContact-Domain': sipDomain.toLowerCase(),
  };
  const variables = (values: Record<string, string>, open: string, close: string) =>
    `${open}${Object.entries(values)
      .map(([name, value]) => `${name}=${value}`)
      .join(',')}${close}`;
  return (
    `bgapi originate ${variables(deviceLeg, '{', '}')}${phoneDeviceTargets(call.extension, sipDomain)} ` +
    `&bridge(${variables(remoteLeg, '[', ']')}${input.dialTemplate.replace('{number}', call.destination)})`
  );
}

/** a FreeSWITCH event of a Phone leg: not customer work, so customer-call routing must not see it */
export function isPhoneCallLeg(event: { [PHONE_CALL_VARIABLE]?: unknown }): boolean {
  const value = event[PHONE_CALL_VARIABLE];
  return typeof value === 'string' && value !== '';
}

export interface PhoneCallDispatcherOptions {
  database: PrismaClient;
  esl: ManagedVoiceEslTransport;
  nodeId: string;
  numberHashKey: string;
  dialTemplate: string;
  sipDomain(tenantId: string): Promise<string | undefined>;
  outbound(
    tenantId: string,
  ): Promise<{ callerId: string; allowedCountryCodes: readonly string[] } | undefined>;
  now?: () => Date;
  log?: (message: string, detail?: unknown) => void;
  /** FreeSWITCH refused an originate; absent = the call is failed here */
  originateFailed?(tenantId: string, callId: string, cause: string): Promise<void>;
}

export class PhoneCallDispatcher {
  private readonly now: () => Date;
  private readonly log: (message: string, detail?: unknown) => void;

  constructor(private readonly options: PhoneCallDispatcherOptions) {
    if (Buffer.byteLength(options.numberHashKey, 'utf8') < 32)
      throw new Error('PHONE_NUMBER_HASH_KEY_TOO_SHORT');
    if (!options.dialTemplate.includes('{number}')) throw new Error('PHONE_DIAL_TEMPLATE_INVALID');
    this.now = options.now ?? (() => new Date());
    this.log =
      options.log ?? ((message, detail) => console.error(`[telephony] ${message}`, detail));
  }

  /** Job-UUID of an accepted originate -> the call, until FreeSWITCH reports the job's result */
  private readonly jobs = new Map<string, { tenantId: string; callId: string }>();

  /**
   * FreeSWITCH finished an originate: `-ERR` (device not registered, not answered, route refused) fails the call.
   * `+OK` means the device answered and the bridge started; the outcome after that is step 2 (history)
   */
  async backgroundJob(jobUuid: string, body: string): Promise<void> {
    const job = this.jobs.get(jobUuid);
    if (!job) return;
    this.jobs.delete(jobUuid);
    if (body.startsWith('+OK')) return;
    const cause = /^-ERR\s+([A-Z_]{1,64})/.exec(body)?.[1] ?? 'UNKNOWN';
    // #1112 step 2: the outcome recorder decides, in the same order as the legs' hangup events
    if (this.options.originateFailed)
      return this.options.originateFailed(job.tenantId, job.callId, cause);
    await withTenantDatabaseTransaction(this.options.database, job.tenantId, (transaction) =>
      this.fail(transaction, job.tenantId, job.callId, `ORIGINATE_${cause}`, 'DIALING'),
    ).catch((failure: unknown) => this.log('phone call failure not recorded', failure));
  }

  /** claims and dials the pending Phone calls of one tenant; returns how many were dialled */
  async dispatch(tenantId: string, limit = 4): Promise<number> {
    const claimed = await withTenantDatabaseTransaction(
      this.options.database,
      tenantId,
      async (transaction) => {
        const rows = await transaction.$queryRaw<(PendingPhoneCall & { databaseNow: Date })[]>`
          SELECT pc.id, pc.tenant_id AS "tenantId", pc.user_id AS "userId",
                 pc.client_request_id AS "clientRequestId", pc.destination, pc.extension,
                 pc.device_leg_uuid AS "deviceLegUuid", pc.remote_leg_uuid AS "remoteLegUuid",
                 pc.expires_at AS "expiresAt", d.decision::text AS decision,
                 d.purpose AS "decisionPurpose", d.source AS "decisionSource",
                 d.action_key AS "decisionActionKey", d.input_hash AS "decisionInputHash",
                 d.decided_at AS "decidedAt", clock_timestamp() AS "databaseNow"
          FROM phone_calls pc
          JOIN cg_decision_logs d ON d.tenant_id = pc.tenant_id AND d.id = pc.decision_id
          WHERE pc.tenant_id = ${tenantId}::uuid AND pc.status = 'PENDING'
          ORDER BY pc.created_at, pc.id
          LIMIT ${limit}
          FOR UPDATE OF pc SKIP LOCKED`;
        const ready: { call: PendingPhoneCall; callerId: string }[] = [];
        if (rows.length === 0) return ready;
        const outbound = await this.options.outbound(tenantId);
        // the decision time and the expiry come from the database clock, so compare with it (tests inject now)
        const now = this.options.now ? this.now() : rows[0].databaseNow;
        for (const call of rows) {
          const check = checkPhoneCall(call, {
            numberHashKey: this.options.numberHashKey,
            now,
            outbound,
          });
          if (check.ok) {
            await transaction.$executeRaw`
              UPDATE phone_calls SET status = 'DIALING', telephony_node_id = ${this.options.nodeId},
                dispatched_at = clock_timestamp()
              WHERE tenant_id = ${tenantId}::uuid AND id = ${call.id}::uuid AND status = 'PENDING'`;
            ready.push({ call, callerId: check.callerId });
          } else {
            await this.fail(transaction, tenantId, call.id, check.reason, 'PENDING');
            this.log('phone call refused', { callId: call.id, reason: check.reason });
          }
        }
        return ready;
      },
    );

    let dialled = 0;
    for (const { call, callerId } of claimed) {
      try {
        const sipDomain = (await this.options.sipDomain(tenantId))?.toLowerCase();
        if (!sipDomain || !SIP_DOMAIN.test(sipDomain)) {
          await withTenantDatabaseTransaction(this.options.database, tenantId, (transaction) =>
            this.fail(transaction, tenantId, call.id, 'TENANT_DOMAIN_INVALID', 'DIALING'),
          );
          continue;
        }
        let reply: string;
        try {
          reply = await this.options.esl.request(
            phoneOriginateCommand({
              call,
              callerId,
              sipDomain,
              dialTemplate: this.options.dialTemplate,
              nodeId: this.options.nodeId,
            }),
          );
        } catch (error) {
          // no reply: FreeSWITCH may still have taken the command, so this is not a known failure
          this.log('phone call originate unconfirmed', {
            callId: call.id,
            error: error instanceof Error ? error.message : String(error),
          });
          await withTenantDatabaseTransaction(this.options.database, tenantId, (transaction) =>
            this.fail(transaction, tenantId, call.id, 'ORIGINATE_UNCONFIRMED', 'DIALING'),
          );
          continue;
        }
        if (!reply.startsWith('+OK')) {
          this.log('phone call originate rejected', { callId: call.id });
          await withTenantDatabaseTransaction(this.options.database, tenantId, (transaction) =>
            this.fail(transaction, tenantId, call.id, 'ORIGINATE_REJECTED', 'DIALING'),
          );
          continue;
        }
        const jobUuid = JOB_UUID.exec(reply)?.[1];
        if (jobUuid) {
          if (this.jobs.size >= 1000) this.jobs.delete(this.jobs.keys().next().value!);
          this.jobs.set(jobUuid, { tenantId, callId: call.id });
        }
        dialled++;
      } catch (error) {
        // the claim is committed: never retried, so a failure here cannot become a second call
        this.log('phone call failure not recorded', {
          callId: call.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return dialled;
  }

  private fail(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    id: string,
    reason: string,
    from: 'PENDING' | 'DIALING',
  ) {
    return transaction.$executeRaw`
      UPDATE phone_calls SET status = 'FAILED', failure_reason = ${reason},
        dispatched_at = coalesce(dispatched_at, clock_timestamp()), telephony_node_id = ${this.options.nodeId}
      WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid AND status = ${from}`;
  }
}
