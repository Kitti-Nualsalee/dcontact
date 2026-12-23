import { createHash } from 'node:crypto';
import {
  WAITING_TOKEN,
  type ManagedVoiceDirectCommand,
  type ManagedVoiceDirectPort,
  type ManagedVoiceEvent,
  type ManagedVoiceHeldCustomer,
} from '@d-contact/router';
import {
  isOutboundCallerId,
  OUTBOUND_EXTERNAL_NUMBER,
  outboundNumberDecision,
} from '@d-contact/shared';

export interface ManagedVoiceEslTransport {
  request(command: string): Promise<string>;
}

export class ManagedVoiceReconciliationRequiredError extends Error {
  readonly code = 'MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN';
  readonly actionRequired = true;
  constructor() {
    super('MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN_ACTION_REQUIRED');
    this.name = 'ManagedVoiceReconciliationRequiredError';
  }
}

/** originate needs an ACTIVE tenant; bind checks the channel of an existing call (including cleanup commands) */
export type ManagedVoiceSipDomainPurpose = 'originate' | 'bind';

/** Looks up the SIP domain of the tenant per command (#979); used when a single process serves several tenants */
export type ManagedVoiceSipDomainResolver = (
  tenantId: string,
  purpose: ManagedVoiceSipDomainPurpose,
) => Promise<string | undefined>;

const sipDomainPattern = /^[A-Za-z0-9.-]{1,253}$/;
const internalNumber = /^1[0-9]{3}$/;
/** a FreeSWITCH dial string with `{number}`, e.g. `sofia/pstn-sim/{number}@192.168.31.206:5060` */
const dialTemplatePattern = /^[A-Za-z0-9_./:@-]*\{number\}[A-Za-z0-9_./:@-]*$/;

/** #1129: a tenant's outside dialing as the platform operator set it; undefined = off or no caller ID */
export type ManagedVoiceOutboundSettings = (
  tenantId: string,
) => Promise<{ callerId: string; allowedCountryCodes: readonly string[] } | undefined>;

/**
 * #1126: how an outside number leaves the switch: through Kamailio (ADR-038), never straight to a carrier.
 * Kamailio picks the trunk from the caller ID, so each tenant needs the number it presents (#1129: set per
 * tenant by the platform operator)
 */
export interface ManagedVoiceExternalRoute {
  /** dial string of the Kamailio route with `{number}` for the customer's number */
  dialTemplate: string;
  settings: ManagedVoiceOutboundSettings;
}

/**
 * Reads TELEPHONY_EXTERNAL_DIAL_TEMPLATE; unset = no outside route (outside numbers are rejected).
 * The caller ID per tenant is data since #1129 (TELEPHONY_EXTERNAL_CALLER_IDS is no longer read)
 */
export function readManagedVoiceExternalDialTemplate(env: NodeJS.ProcessEnv): string | undefined {
  const dialTemplate = env.TELEPHONY_EXTERNAL_DIAL_TEMPLATE?.trim() ?? '';
  if (!dialTemplate) return undefined;
  if (!dialTemplatePattern.test(dialTemplate))
    throw new Error('TELEPHONY_EXTERNAL_DIAL_TEMPLATE must be a dial string with one {number}');
  return dialTemplate;
}
/** US ringback (`us-ring` in vars.xml) with the commas escaped for an originate `{}` variable list */
export const AGENT_RINGBACK = '%(2000\\,4000\\,440\\,480)';

/** The number an Agent's or user's phone shows for a caller; anything but a plain number never enters a dial string */
export function shownCallerNumber(caller: string | undefined): string {
  return caller && /^\+?[0-9]{3,16}$/.test(caller) ? caller : 'anonymous';
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** What a customer hears while no Agent is on the call: US ringing until somebody answers */
export const WAITING_SOUND = 'tone_stream://%(2000,4000,440,480);loops=-1';
/** Variable on the customer's leg: FreeSWITCH keeps the customer when the leg of the Agent goes away */
const KEEP_CUSTOMER = 'park_after_bridge';

/** uuid_bridge answers before the legs are joined; this is how long the join is looked for before the command repeats */
const JOIN_PROBES = 8;
const JOIN_PROBE_MS = 200;

/**
 * How long after the time of an offer its originate is surely over. FreeSWITCH gives up at `originate_timeout`, which
 * is that time (rounded up to a second); the rest is for a lookup of the Agent's phone that began before it (3 seconds)
 */
export const ORIGINATE_OVER_MS = 10_000;

/**
 * Originate results that say the phone was never reached. A phone that rang and was declined, was busy or was not
 * answered gives another cause (CALL_REJECTED, USER_BUSY, NO_USER_RESPONSE, NO_ANSWER)
 */
const UNREACHED = new Set([
  'USER_NOT_REGISTERED',
  'SUBSCRIBER_ABSENT',
  'UNALLOCATED_NUMBER',
  'NO_ROUTE_DESTINATION',
  'DESTINATION_OUT_OF_ORDER',
  'NETWORK_OUT_OF_ORDER',
  'NORMAL_TEMPORARY_FAILURE',
]);

type ManagedVoiceAnswer = { confirmed: boolean; customer?: ManagedVoiceHeldCustomer };

export class FreeSwitchManagedVoiceAdapter implements ManagedVoiceDirectPort {
  private readonly executing = new Map<string, Promise<ManagedVoiceAnswer>>();
  private readonly completedJobs = new Map<string, string>();
  /** what rings an Agent now, by the Agent's leg, until FreeSWITCH gives the result */
  private readonly ringing = new Map<string, ManagedVoiceDirectCommand>();
  private unreached: ManagedVoiceEvent[] = [];
  constructor(
    private readonly esl: ManagedVoiceEslTransport,
    private readonly nodeId: string,
    private readonly sipDomain: string | ManagedVoiceSipDomainResolver,
    private readonly externalRoute?: ManagedVoiceExternalRoute,
  ) {
    if (
      !/^[A-Za-z0-9_.-]{1,128}$/.test(nodeId) ||
      (typeof sipDomain === 'string' && !sipDomainPattern.test(sipDomain)) ||
      (externalRoute !== undefined && !dialTemplatePattern.test(externalRoute.dialTemplate))
    )
      throw new Error('MANAGED_VOICE_INVALID_CONFIGURATION');
  }

  /**
   * #1365 how a voice bot at an outside number is called: the tenant's outside route, as for an Agent's outside
   * call (#1129). The bot sees the tenant's number; undefined when the tenant has no usable route to the number.
   */
  async botRoute(
    tenantId: string,
    number: string,
  ): Promise<{ dialString: string; variables: Record<string, string> } | undefined> {
    if (!this.externalRoute || !OUTBOUND_EXTERNAL_NUMBER.test(number)) return undefined;
    const outbound = await this.externalRoute.settings(tenantId);
    if (!outbound || !isOutboundCallerId(outbound.callerId)) return undefined;
    if (outboundNumberDecision(number, outbound.allowedCountryCodes) !== 'ALLOWED')
      return undefined;
    const sipDomain = await this.tenantSipDomain(tenantId, 'originate');
    return {
      dialString: this.externalRoute.dialTemplate.replace('{number}', number),
      variables: {
        origination_caller_id_number: outbound.callerId,
        origination_caller_id_name: outbound.callerId,
        // a G.711 trunk; `^^:` makes `:` the list separator, so no comma needs escaping
        absolute_codec_string: '^^:PCMU:PCMA',
        // Kamailio takes the tenant from this header and removes it before the trunk (kamailio.cfg FROM_MEDIA)
        'sip_h_X-DContact-Domain': sipDomain.toLowerCase(),
        domain_name: sipDomain,
      },
    };
  }

  private async tenantSipDomain(
    tenantId: string,
    purpose: ManagedVoiceSipDomainPurpose,
  ): Promise<string> {
    if (typeof this.sipDomain === 'string') return this.sipDomain;
    const domain = await this.sipDomain(tenantId, purpose);
    if (!domain || !sipDomainPattern.test(domain))
      throw new Error('MANAGED_VOICE_TENANT_SIP_DOMAIN_UNAVAILABLE');
    return domain;
  }

  async ready(): Promise<boolean> {
    return /^UP\s+\d+\s+years?\b/im.test(await this.esl.request('api status'));
  }

  /** The phones that could not be reached since the last call. FreeSWITCH makes no leg for them, so no event tells */
  takeUnreached(): ManagedVoiceEvent[] {
    return this.unreached.splice(0);
  }

  private ring(command: ManagedVoiceDirectCommand) {
    // a result that never comes must not keep its command for ever
    if (this.ringing.size >= 1000) this.ringing.delete(this.ringing.keys().next().value!);
    this.ringing.set(command.blegUuid, command);
  }

  private rung(blegUuid: string, result: string) {
    const command = this.ringing.get(blegUuid);
    this.ringing.delete(blegUuid);
    const cause = /^-ERR\s+([A-Z_]{1,64})/.exec(result)?.[1];
    if (!command || !cause || !UNREACHED.has(cause)) return;
    this.unreached.push({
      tenantId: command.tenantId,
      telephonyNodeId: command.telephonyNodeId,
      callUuid: command.callUuid,
      type: 'call.hangup',
      offerId: command.offerId!,
      agentId: command.agentId!,
      blegUuid,
      unreached: cause,
    });
  }

  /** `result` is the body of the event: `+OK …` or `-ERR <cause>` */
  async backgroundJob(jobUuid: string, result = '') {
    if (!uuid.test(jobUuid)) throw new Error('MANAGED_VOICE_INVALID_JOB');
    const blegUuid = await this.global(`dcontact_job_${jobUuid}`);
    if (!uuid.test(blegUuid)) {
      if (this.completedJobs.size >= 1000)
        this.completedJobs.delete(this.completedJobs.keys().next().value!);
      this.completedJobs.set(jobUuid, result);
      return;
    }
    this.completedJobs.delete(jobUuid);
    await this.accepted(`api global_setvar dcontact_offer_${blegUuid}=SETTLED`);
    this.rung(blegUuid, result);
  }

  async bindCaller(tenantId: string, callUuid: string) {
    if (!uuid.test(tenantId) || !uuid.test(callUuid))
      throw new Error('MANAGED_VOICE_INVALID_CALLER');
    if (!(await this.exists(callUuid))) return;
    // Multi-tenant: the channel must come from the SIP domain of the tenant being bound, otherwise a call could be bound across tenants
    if (
      typeof this.sipDomain !== 'string' &&
      (await this.variable(callUuid, 'domain_name')) !==
        (await this.tenantSipDomain(tenantId, 'bind'))
    ) {
      // A caller that hung up between the probes is simply gone, like the uuid_exists check above
      if (!(await this.exists(callUuid))) return;
      throw new Error('MANAGED_VOICE_CHANNEL_SCOPE_MISMATCH');
    }
    for (const [name, value] of Object.entries({
      dcontact_tenant_id: tenantId,
      dcontact_node_id: this.nodeId,
      dcontact_call_uuid: callUuid,
    })) {
      const current = await this.variable(callUuid, name);
      if (current !== '_undef_' && current !== value) {
        if (!(await this.exists(callUuid))) return;
        throw new Error('MANAGED_VOICE_CHANNEL_SCOPE_MISMATCH');
      }
      await this.accepted(`api uuid_setvar ${callUuid} ${name} ${value}`);
    }
  }

  private validate(command: ManagedVoiceDirectCommand) {
    if (
      command.telephonyNodeId !== this.nodeId ||
      ![command.commandId, command.tenantId, command.interactionId, command.callUuid].every(
        (value) => uuid.test(value),
      ) ||
      (command.offerId !== null && !uuid.test(command.offerId)) ||
      !uuid.test(command.blegUuid) ||
      command.blegUuid === command.callUuid ||
      (['transfer.hold', 'transfer.bridge', 'consult.create', 'consult.bridge'].includes(
        command.type,
      ) &&
        (!command.offerId || !command.transferId)) ||
      ((command.type === 'consult.create' || command.type === 'consult.bridge') &&
        (!uuid.test(command.firstLegUuid ?? '') || command.firstLegUuid === command.blegUuid))
    )
      throw new Error('MANAGED_VOICE_INVALID_COMMAND');
  }

  private async exists(channel: string): Promise<boolean> {
    const value = await this.esl.request(`api uuid_exists ${channel}`);
    if (value !== 'true' && value !== 'false') throw new Error('MANAGED_VOICE_PROBE_UNCONFIRMED');
    return value === 'true';
  }

  private async variable(channel: string, name: string): Promise<string> {
    return this.esl.request(`api uuid_getvar ${channel} ${name}`);
  }

  private async global(name: string): Promise<string> {
    const value = await this.esl.request(`api global_getvar ${name}`);
    if (value === '-ERR no reply' || value === '_undef_') return '';
    if (value.startsWith('-ERR')) throw new Error('MANAGED_VOICE_GLOBAL_PROBE_UNCONFIRMED');
    return value;
  }

  /**
   * Checks the channel carries this managed call's scope. Returns false when the channel disappeared while it was
   * being read: uuid_exists can report a leg that FreeSWITCH destroys before the next uuid_getvar (a hangup racing
   * the probe), and that is absence, not a foreign channel. A mismatch on a channel that still exists throws
   */
  private async owned(
    command: ManagedVoiceDirectCommand,
    channel: string,
    offer: boolean,
  ): Promise<boolean> {
    const expected: Record<string, string> = {
      dcontact_tenant_id: command.tenantId,
      dcontact_node_id: command.telephonyNodeId,
      dcontact_call_uuid: command.callUuid,
      ...(offer ? { dcontact_offer_id: command.offerId ?? '' } : {}),
      ...(offer && command.agentId ? { dcontact_agent_id: command.agentId } : {}),
      ...(offer ? { dcontact_bleg_uuid: command.blegUuid } : {}),
    };
    for (const [name, value] of Object.entries(expected)) {
      if ((await this.variable(channel, name)) === value) continue;
      if (!(await this.exists(channel))) return false;
      throw new Error('MANAGED_VOICE_CHANNEL_SCOPE_MISMATCH');
    }
    return true;
  }

  async readback(command: ManagedVoiceDirectCommand) {
    this.validate(command);
    let callerExists = await this.exists(command.callUuid);
    let blegExists = command.blegUuid ? await this.exists(command.blegUuid) : false;
    if (callerExists) callerExists = await this.owned(command, command.callUuid, false);
    if (blegExists) blegExists = await this.owned(command, command.blegUuid!, true);
    const rings = ['offer.create', 'callback.originate', 'consult.create'].includes(command.type);
    const answered = rings && blegExists && (await this.answered(command.blegUuid));
    return { callerExists, blegExists, ...(answered ? { blegAnswered: true as const } : {}) };
  }

  private async answered(leg: string): Promise<boolean> {
    const time = await this.variable(leg, 'answered_time');
    if (/^\d+$/.test(time)) return Number(time) > 0;
    // gone since it was read, or an answer that says nothing: that must not pass for a phone that still rings
    if (!(await this.exists(leg))) return false;
    throw new Error('MANAGED_VOICE_PROBE_UNCONFIRMED');
  }

  /**
   * Whether the originate of the command can no longer make a leg. Its result settles that at once; this is for a result
   * that was lost with the Telephony that asked for it. Only the time tells then: no leg yet can also be a late one
   */
  private originateOver(command: ManagedVoiceDirectCommand): boolean {
    return Date.now() >= Date.parse(command.expiresAt ?? '') + ORIGINATE_OVER_MS;
  }

  private async accepted(value: string) {
    if (!(await this.esl.request(value)).startsWith('+OK'))
      throw new Error('MANAGED_VOICE_COMMAND_UNCONFIRMED');
  }

  execute(command: ManagedVoiceDirectCommand): Promise<ManagedVoiceAnswer> {
    const key = JSON.stringify(command);
    const existing = this.executing.get(key);
    if (existing) return existing;
    const operation = this.dispatch(command).finally(() => this.executing.delete(key));
    this.executing.set(key, operation);
    return operation;
  }

  private marker(command: ManagedVoiceDirectCommand) {
    return `dcontact_offer_${command.blegUuid}`;
  }

  /**
   * `caller` is left out: it is only what the phone shows, and an offer sent by one version must still match when
   * another version replays it
   */
  private fingerprint(command: ManagedVoiceDirectCommand) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          command.commandId,
          command.tenantId,
          command.telephonyNodeId,
          command.interactionId,
          command.callUuid,
          command.offerId,
          command.blegUuid,
          command.agentId,
          command.agentExtension,
          command.expiresAt,
          ...(command.type === 'callback.originate'
            ? [
                command.type,
                command.destination,
                ...(command.hideDestination ? ['hideDestination'] : []),
              ]
            : []),
        ]),
      )
      .digest('hex');
  }

  private async dispatch(command: ManagedVoiceDirectCommand): Promise<ManagedVoiceAnswer> {
    this.validate(command);
    if (command.type === 'offer.create' || command.type === 'consult.create') {
      if (
        !command.blegUuid ||
        !command.offerId ||
        !command.agentId ||
        !uuid.test(command.agentId) ||
        !/^[0-9]{4,6}$/.test(command.agentExtension ?? '') ||
        !command.expiresAt ||
        !Number.isFinite(Date.parse(command.expiresAt))
      )
        throw new Error('MANAGED_VOICE_INVALID_OFFER');
      if (!(await this.exists(command.callUuid))) return { confirmed: false };
      if (!(await this.owned(command, command.callUuid, false))) return { confirmed: false };
      if (await this.exists(command.blegUuid)) {
        if (!(await this.owned(command, command.blegUuid, true))) return { confirmed: false };
        if (
          (await this.variable(command.blegUuid, 'dcontact_command_fingerprint')) !==
          this.fingerprint(command)
        ) {
          if (!(await this.exists(command.blegUuid))) return { confirmed: false };
          throw new Error('MANAGED_VOICE_COMMAND_PAYLOAD_MISMATCH');
        }
        return {
          confirmed:
            (await this.variable(command.blegUuid, 'dcontact_command_id')) === command.commandId,
        };
      }
      const remaining = Math.min(
        // AM2.1: the longest offer a queue may set; the Router sends the expiry of this one
        60,
        Math.ceil((Date.parse(command.expiresAt) - Date.now()) / 1000),
      );
      if (remaining <= 0) return { confirmed: false };
      const sipDomain = await this.tenantSipDomain(command.tenantId, 'originate');
      const marker = await this.global(this.marker(command));
      if (marker !== '_undef_' && marker !== '') {
        if (marker !== this.fingerprint(command))
          throw new Error('MANAGED_VOICE_COMMAND_PAYLOAD_MISMATCH');
        return { confirmed: false };
      }
      await this.accepted(`api global_setvar ${this.marker(command)}=${this.fingerprint(command)}`);
      const callerNumber = shownCallerNumber(command.caller);
      const variables = {
        origination_uuid: command.blegUuid,
        // no name: D-Phone reads the names "Callback" and "Phone" as other kinds of calls
        origination_caller_id_number: callerNumber,
        // the bridge must not replace a withheld number with what the caller's leg carries
        ...(callerNumber === 'anonymous' || command.customerWithheld
          ? { ignore_display_updates: 'true' }
          : {}),
        dcontact_command_id: command.commandId,
        dcontact_command_fingerprint: this.fingerprint(command),
        dcontact_tenant_id: command.tenantId,
        dcontact_node_id: this.nodeId,
        dcontact_call_uuid: command.callUuid,
        dcontact_offer_id: command.offerId,
        dcontact_agent_id: command.agentId,
        dcontact_bleg_uuid: command.blegUuid,
        domain_name: sipDomain,
        originate_timeout: String(remaining),
        park_after_bridge: 'true',
        hangup_after_bridge: 'true',
      };
      this.ring(command);
      const response = await this.esl.request(
        `bgapi originate {${Object.entries(variables)
          .map(([name, value]) => `${name}=${value}`)
          .join(',')}}user/${command.agentExtension}@${sipDomain} &park()`,
      );
      if (!response.startsWith('+OK')) throw new Error('MANAGED_VOICE_COMMAND_UNCONFIRMED');
      const jobUuid = /Job-UUID:\s*([0-9a-f-]{36})/i.exec(response)?.[1];
      if (!jobUuid || !uuid.test(jobUuid)) throw new Error('MANAGED_VOICE_JOB_UNCONFIRMED');
      await this.accepted(`api global_setvar dcontact_job_${jobUuid}=${command.blegUuid}`);
      if (this.completedJobs.has(jobUuid))
        await this.backgroundJob(jobUuid, this.completedJobs.get(jobUuid));
      // the first Agent hears ringing until the second one answers; without it the line is only silent
      if (command.firstLegUuid && (await this.ofCall(command, command.firstLegUuid)))
        await this.esl.request(
          `api uuid_broadcast ${command.firstLegUuid} playback::${WAITING_SOUND} aleg`,
        );
      if (!(await this.exists(command.blegUuid))) return { confirmed: false };
      if (!(await this.owned(command, command.blegUuid, true))) return { confirmed: false };
      return {
        confirmed:
          (await this.variable(command.blegUuid, 'dcontact_command_id')) === command.commandId,
      };
    }
    if (command.type === 'callback.originate') return this.originateCallback(command);
    const state = await this.readback(command);
    if (command.type === 'call.bridge') {
      if (!state.callerExists || !state.blegExists || !command.blegUuid)
        return { confirmed: false };
      // the two were joined by `transfer.bridge` while the call was still the work of the first Agent
      if (command.takenOver) await this.nameAgent(command);
      // on a held customer `bridge_uuid` may be left from before: then only the Agent's leg tells
      if (
        (await this.variable(command.callUuid, 'bridge_uuid')) === command.blegUuid &&
        ((await this.variable(command.callUuid, KEEP_CUSTOMER)) !== 'true' ||
          (await this.talking(command)))
      )
        return { confirmed: await this.endHold(command.callUuid) };
      await this.nameAgent(command);
      // #979: the customer waits pre-answer until the Agent answers; if the dialplan did not answer (e.g. the pstn context)
      // uuid_bridge with an unanswered leg makes FreeSWITCH drop the customer with DESTINATION_OUT_OF_ORDER
      await this.accepted(`api uuid_answer ${command.callUuid}`);
      await this.accepted(`api uuid_bridge ${command.callUuid} ${command.blegUuid}`);
      return {
        confirmed:
          (await this.variable(command.callUuid, 'bridge_uuid')) === command.blegUuid &&
          (await this.endHold(command.callUuid)),
      };
    }
    if (command.type === 'transfer.hold') {
      try {
        return { confirmed: true, customer: await this.hold(command, state) };
      } catch (error) {
        // the customer may have hung up between two of the steps
        if (!(await this.exists(command.callUuid))) return { confirmed: true, customer: 'GONE' };
        throw error;
      }
    }
    if (command.type === 'consult.bridge')
      return { confirmed: state.blegExists && (await this.joinAgents(command)) };
    if (command.type === 'transfer.bridge') {
      try {
        const customer = await this.joinCustomer(command, state);
        return customer ? { confirmed: true, customer } : { confirmed: false };
      } catch (error) {
        if (!(await this.exists(command.callUuid))) return { confirmed: true, customer: 'GONE' };
        throw error;
      }
    }
    if (
      command.type !== 'call.hangup' &&
      command.type !== 'offer.cancel' &&
      command.type !== 'leg.hangup'
    )
      throw new Error('MANAGED_VOICE_UNSUPPORTED_COMMAND');
    const channels = [
      ...(state.blegExists && command.blegUuid ? [command.blegUuid] : []),
      ...(command.type === 'call.hangup' && state.callerExists ? [command.callUuid] : []),
    ];
    for (const channel of channels) {
      const response = await this.esl.request(`api uuid_kill ${channel} NORMAL_CLEARING`);
      if (!response.startsWith('+OK') && (await this.exists(channel))) return { confirmed: false };
    }
    let lost = false;
    if (!state.blegExists && command.blegUuid) {
      const over = this.originateOver(command);
      const marker = await this.global(this.marker(command));
      lost = marker !== '_undef_' && marker !== '' && marker !== 'SETTLED';
      if (lost && !over) throw new ManagedVoiceReconciliationRequiredError();
    }
    // also for a lost result: a leg that came up since the first look is killed by the next try
    const after = await this.readback(command);
    if ((state.blegExists || lost) && !after.blegExists)
      await this.accepted(`api global_setvar ${this.marker(command)}=SETTLED`);
    return {
      confirmed: !after.blegExists && (command.type !== 'call.hangup' || !after.callerExists),
    };
  }

  /**
   * Whether the Agent's leg is bridged with the customer now. It is read from the leg of the Agent: the customer's leg
   * keeps `bridge_uuid` and `signal_bond` of the last bridge after the two were taken apart
   */
  private async talking(
    command: ManagedVoiceDirectCommand,
    to = command.callUuid,
  ): Promise<boolean> {
    return (await this.variable(command.blegUuid, 'signal_bond')) === to;
  }

  /** Writes on the customer's leg which Agent has the call, for the events of that leg */
  private async nameAgent(command: ManagedVoiceDirectCommand) {
    if (!command.offerId || !command.agentId || !uuid.test(command.agentId))
      throw new Error('MANAGED_VOICE_INVALID_OFFER');
    for (const [name, value] of Object.entries({
      dcontact_offer_id: command.offerId,
      dcontact_agent_id: command.agentId,
      dcontact_bleg_uuid: command.blegUuid,
    }))
      await this.accepted(`api uuid_setvar ${command.callUuid} ${name} ${value}`);
  }

  /** Whether the leg is there and belongs to the call of the command */
  private async ofCall(command: ManagedVoiceDirectCommand, leg: string): Promise<boolean> {
    return (await this.exists(leg)) && (await this.owned(command, leg, false));
  }

  private async joined(command: ManagedVoiceDirectCommand, to?: string): Promise<boolean> {
    for (let probe = 1; ; probe++) {
      if (await this.talking(command, to)) return true;
      if (probe === JOIN_PROBES) return false;
      await new Promise((done) => setTimeout(done, JOIN_PROBE_MS));
    }
  }

  /** #1267: the two Agents talk while the customer waits. Neither leg ends with the other: each still has a customer. */
  private async joinAgents(command: ManagedVoiceDirectCommand): Promise<boolean> {
    const first = command.firstLegUuid!;
    if (!(await this.ofCall(command, first))) return false;
    if (await this.talking(command, first)) return true;
    for (const leg of [first, command.blegUuid]) await this.outliveBridge(leg, true);
    await this.esl.request(`api uuid_break ${first} all`);
    await this.accepted(`api uuid_bridge ${first} ${command.blegUuid}`);
    return this.joined(command, first);
  }

  /** Every leg of an Agent is made with both variables; `hangup_after_bridge` would win when the other Agent leaves */
  private async outliveBridge(leg: string, outlive: boolean) {
    await this.accepted(`api uuid_setvar ${leg} hangup_after_bridge ${!outlive}`);
  }

  /**
   * #1267: joins the waiting customer to the Agent of the command, who may still talk to the other Agent. The customer
   * is kept through every step, so a join that fails leaves the customer waiting. Undefined = not to be told yet
   */
  private async joinCustomer(
    command: ManagedVoiceDirectCommand,
    legs: { callerExists: boolean; blegExists: boolean },
  ): Promise<ManagedVoiceHeldCustomer | undefined> {
    const customer = command.callUuid;
    if (!legs.callerExists) return 'GONE';
    if (!legs.blegExists) return 'HELD';
    if (!(await this.talking(command))) {
      await this.accepted(`api uuid_setvar ${customer} ${KEEP_CUSTOMER} true`);
      await this.accepted(`api uuid_setvar ${customer} uuid_bridge_park_on_cancel true`);
      // the ringing this Agent may still hear
      await this.esl.request(`api uuid_break ${command.blegUuid} all`);
      await this.accepted(`api uuid_bridge ${customer} ${command.blegUuid}`);
      if (!(await this.joined(command))) {
        if (!(await this.exists(customer))) return 'GONE';
        return (await this.exists(command.blegUuid)) ? undefined : 'HELD';
      }
    }
    await this.outliveBridge(command.blegUuid, false);
    if (!(await this.endHold(customer))) return undefined;
    return 'WITH_AGENT';
  }

  /**
   * #1267 (ADR-043 item 3): the customer stays on the line and the Agent's leg is taken off it, still connected. Every
   * step reads the real state first, so a command that arrives again ends where the first one did.
   */
  private async hold(
    command: ManagedVoiceDirectCommand,
    legs: { callerExists: boolean; blegExists: boolean },
  ): Promise<ManagedVoiceHeldCustomer> {
    const customer = command.callUuid;
    if (!legs.callerExists) return 'GONE';
    // before the legs are taken apart: without it the customer can go together with the Agent's leg
    await this.accepted(`api uuid_setvar ${customer} ${KEEP_CUSTOMER} true`);
    // uuid_bridge answers before FreeSWITCH has joined the legs: it waits for audio from the customer. A customer who
    // sends none is still between the two states here, and this keeps that customer when the Agent's leg goes away
    await this.accepted(`api uuid_setvar ${customer} uuid_bridge_park_on_cancel true`);
    if ((await this.variable(customer, KEEP_CUSTOMER)) !== 'true')
      throw new Error('MANAGED_VOICE_HOLD_UNCONFIRMED');
    if (legs.blegExists) {
      await this.esl.request(`api uuid_transfer ${command.blegUuid} park: inline`);
      if (await this.talking(command)) {
        if (!(await this.endHold(customer))) throw new Error('MANAGED_VOICE_HOLD_UNCONFIRMED');
        return 'WITH_AGENT';
      }
    }
    // the file of the first Agent has neither the waiting sound nor what the customer says meanwhile. It refuses when
    // nothing is recorded; `SegmentRecordings.close` checks that nothing is. For a consult it is paused already
    if (!command.consult) await this.esl.request(`api uuid_record ${customer} stop all`);
    // FreeSWITCH leaves it on the leg, and the next bridge is confirmed by it
    await this.accepted(`api uuid_setvar ${customer} bridge_uuid`);
    await this.esl.request(`api uuid_break ${customer} all`);
    // a customer who waits in silence is still held, so the answer to this does not change the result
    await this.esl.request(
      `api uuid_broadcast ${customer} playback::{dcontact_play=${WAITING_TOKEN}}${WAITING_SOUND} aleg`,
    );
    return (await this.exists(customer)) ? 'HELD' : 'GONE';
  }

  /** The customer talks to an Agent (again): from here the call ends with that Agent's leg, as any other call. */
  private async endHold(customer: string): Promise<boolean> {
    if ((await this.variable(customer, KEEP_CUSTOMER)) !== 'true') return true;
    await this.accepted(`api uuid_setvar ${customer} uuid_bridge_park_on_cancel`);
    await this.accepted(`api uuid_setvar ${customer} ${KEEP_CUSTOMER}`);
    return (await this.variable(customer, KEEP_CUSTOMER)) !== 'true';
  }

  /**
   * #1061: ring the Agent first (the offer leg), then FreeSWITCH dials the customer's number and bridges
   * it once the Agent answers. An internal number is a user of the directory; #1126 an outside number leaves
   * through Kamailio with the tenant's SIP domain and caller ID, and Kamailio picks the trunk (ADR-038). The customer leg gets the call's UUID and scope variables so its events and
   * readback belong to the same managed call. Replays are confirmed from the offer leg like offer.create
   */
  private async originateCallback(
    command: ManagedVoiceDirectCommand,
  ): Promise<{ confirmed: boolean }> {
    if (
      !command.offerId ||
      !command.agentId ||
      !uuid.test(command.agentId) ||
      !/^[0-9]{4,6}$/.test(command.agentExtension ?? '') ||
      !(
        internalNumber.test(command.destination ?? '') ||
        OUTBOUND_EXTERNAL_NUMBER.test(command.destination ?? '')
      ) ||
      !command.expiresAt ||
      !Number.isFinite(Date.parse(command.expiresAt))
    )
      throw new Error('MANAGED_VOICE_INVALID_OFFER');
    if (await this.exists(command.blegUuid)) {
      if (!(await this.owned(command, command.blegUuid, true))) return { confirmed: false };
      if (
        (await this.variable(command.blegUuid, 'dcontact_command_fingerprint')) !==
        this.fingerprint(command)
      ) {
        if (!(await this.exists(command.blegUuid))) return { confirmed: false };
        throw new Error('MANAGED_VOICE_COMMAND_PAYLOAD_MISMATCH');
      }
      return {
        confirmed:
          (await this.variable(command.blegUuid, 'dcontact_command_id')) === command.commandId,
      };
    }
    const remaining = Math.min(20, Math.ceil((Date.parse(command.expiresAt) - Date.now()) / 1000));
    if (remaining <= 0) return { confirmed: false };
    const sipDomain = await this.tenantSipDomain(command.tenantId, 'originate');
    const external = !internalNumber.test(command.destination!);
    const outbound =
      external && this.externalRoute
        ? await this.externalRoute.settings(command.tenantId)
        : undefined;
    const callerId = outbound?.callerId;
    // checked before the marker: a tenant without a route never rings its Agent for a call that cannot connect.
    // The Dialer checked the same rules; this catches settings changed since (#1129)
    if (external && (!outbound || !isOutboundCallerId(outbound.callerId)))
      throw new Error('MANAGED_VOICE_EXTERNAL_ROUTE_UNAVAILABLE');
    if (
      external &&
      outboundNumberDecision(command.destination!, outbound!.allowedCountryCodes) !== 'ALLOWED'
    )
      throw new Error('MANAGED_VOICE_EXTERNAL_NUMBER_NOT_ALLOWED');
    const marker = await this.global(this.marker(command));
    if (marker !== '_undef_' && marker !== '') {
      if (marker !== this.fingerprint(command))
        throw new Error('MANAGED_VOICE_COMMAND_PAYLOAD_MISMATCH');
      return { confirmed: false };
    }
    await this.accepted(`api global_setvar ${this.marker(command)}=${this.fingerprint(command)}`);
    const agentLeg = {
      origination_uuid: command.blegUuid,
      // D-Phone shows the number being called back, unless the Agent's team may not see the customer. The bridge must
      // not send it later either (FreeSWITCH updates the display with the customer leg's number)
      origination_caller_id_number: command.hideDestination ? 'anonymous' : command.destination!,
      origination_caller_id_name: 'Callback',
      ...(command.hideDestination ? { ignore_display_updates: 'true' } : {}),
      dcontact_command_id: command.commandId,
      dcontact_command_fingerprint: this.fingerprint(command),
      dcontact_tenant_id: command.tenantId,
      dcontact_node_id: this.nodeId,
      dcontact_call_uuid: command.callUuid,
      dcontact_offer_id: command.offerId,
      dcontact_agent_id: command.agentId,
      dcontact_bleg_uuid: command.blegUuid,
      domain_name: sipDomain,
      originate_timeout: String(remaining),
      hangup_after_bridge: 'true',
      // the Agent has answered D-Phone and waits while the customer rings: play US ringback (as dialplan/default.xml
      // does for extension calls) from the start instead of silence. Commas are escaped inside the {} variable list
      ringback: AGENT_RINGBACK,
      instant_ringback: 'true',
    };
    const customerLeg: Record<string, string> = {
      origination_uuid: command.callUuid,
      origination_caller_id_number: external ? callerId! : command.agentExtension!,
      dcontact_tenant_id: command.tenantId,
      dcontact_node_id: this.nodeId,
      dcontact_call_uuid: command.callUuid,
      domain_name: sipDomain,
      call_timeout: '30',
      // Kamailio takes the tenant from this header and removes it before the trunk (kamailio.cfg FROM_MEDIA)
      // the customer sees the tenant's number, never the Agent leg's "Callback" name
      ...(external
        ? {
            origination_caller_id_name: callerId!,
            // a bridged leg otherwise offers the codec the Agent's browser picked (Opus), which a G.711
            // trunk refuses with 488. `^^:` makes `:` the list separator, so no comma needs escaping
            absolute_codec_string: '^^:PCMU:PCMA',
            'sip_h_X-DContact-Domain': sipDomain.toLowerCase(),
          }
        : {}),
    };
    const customerDialString = external
      ? this.externalRoute!.dialTemplate.replace('{number}', command.destination!)
      : `user/${command.destination}@${sipDomain}`;
    const variables = (values: Record<string, string>, open: string, close: string) =>
      `${open}${Object.entries(values)
        .map(([name, value]) => `${name}=${value}`)
        .join(',')}${close}`;
    this.ring(command);
    const response = await this.esl.request(
      `bgapi originate ${variables(agentLeg, '{', '}')}user/${command.agentExtension}@${sipDomain} ` +
        `&bridge(${variables(customerLeg, '[', ']')}${customerDialString})`,
    );
    if (!response.startsWith('+OK')) throw new Error('MANAGED_VOICE_COMMAND_UNCONFIRMED');
    const jobUuid = /Job-UUID:\s*([0-9a-f-]{36})/i.exec(response)?.[1];
    if (!jobUuid || !uuid.test(jobUuid)) throw new Error('MANAGED_VOICE_JOB_UNCONFIRMED');
    await this.accepted(`api global_setvar dcontact_job_${jobUuid}=${command.blegUuid}`);
    if (this.completedJobs.has(jobUuid))
      await this.backgroundJob(jobUuid, this.completedJobs.get(jobUuid));
    if (!(await this.exists(command.blegUuid))) return { confirmed: false };
    if (!(await this.owned(command, command.blegUuid, true))) return { confirmed: false };
    return {
      confirmed:
        (await this.variable(command.blegUuid, 'dcontact_command_id')) === command.commandId,
    };
  }
}
