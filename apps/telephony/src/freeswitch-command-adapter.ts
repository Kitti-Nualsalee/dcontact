import type { TelephonyCommand } from '@d-contact/shared';

const DEFAULT_DIAL_TEMPLATE = 'user/{extension}@{domain}';

export interface FreeSwitchEslCommandClient {
  command(value: string): Promise<void>;
}

export interface FreeSwitchVoiceTargetResolver {
  resolve(input: {
    tenantId: string;
    targetIdentityId: string;
  }): Promise<{ extension: string } | null>;
}

/** an originate older than this is not run: the Agent has stopped waiting for it */
export const ORIGINATE_TTL_MS = 90_000;
const DROPPED_LIMIT = 1_000;

/** Translates the central command into an ESL command so the Router is not tied to FreeSWITCH syntax */
export class FreeSwitchCommandAdapter {
  /** origination UUIDs cancelled or refused by this process: no leg of them may be made */
  private readonly dropped = new Set<string>();
  /** #1359: originates this process handed to FreeSWITCH, and the ones it dropped without doing so */
  private readonly ran = new Set<string>();
  private readonly notRun = new Set<string>();

  constructor(
    private readonly esl: FreeSwitchEslCommandClient,
    private readonly sipDomain = process.env.FREESWITCH_SIP_DOMAIN ?? 'dcontact.local',
    private readonly telephonyNodeId = process.env.TELEPHONY_NODE_ID ?? 'fs-local',
    private readonly agentDialTemplate = process.env.FREESWITCH_AGENT_DIAL_TEMPLATE ??
      'user/{extension}@{domain}',
    private readonly voiceOriginate: {
      enabled: boolean;
      resolver?: FreeSwitchVoiceTargetResolver;
      targetDialTemplate?: string;
      codecString?: string;
    } = { enabled: false },
  ) {}

  /**
   * `call.bridge` runs on the caller's own leg, so FreeSWITCH would put the caller's number in the INVITE to the
   * Agent's phone (From and Remote-Party-ID) even when the caller hid it. Call this before the call can be routed
   */
  async hideCaller(callUuid: string): Promise<void> {
    await this.esl.command(
      `api uuid_setvar_multi ${callUuid} effective_caller_id_number=anonymous;effective_caller_id_name=anonymous`,
    );
  }

  isDropped(originationUuid: string): boolean {
    return this.dropped.has(originationUuid);
  }

  /** true = the originate was never handed to FreeSWITCH, so the customer was certainly not called */
  isNeverRun(originationUuid: string): boolean {
    return this.notRun.has(originationUuid);
  }

  /** FreeSWITCH answered the originate with -ERR: no leg of it will ever come. Another node's job is ignored */
  originateFailed(originationUuid: string): boolean {
    if (!this.ran.has(originationUuid)) return false;
    this.drop(originationUuid);
    return true;
  }

  private drop(originationUuid: string): void {
    this.remember(this.dropped, originationUuid);
  }

  private refuse(originationUuid: string): void {
    this.drop(originationUuid);
    // a command delivered again after it ran says nothing about what the first run did
    if (!this.ran.has(originationUuid)) this.remember(this.notRun, originationUuid);
  }

  private remember(set: Set<string>, originationUuid: string): void {
    if (set.size >= DROPPED_LIMIT) set.delete(set.values().next().value!);
    set.add(originationUuid);
  }

  /** `issuedAt` = when the command was made; unset = not checked for age */
  async handle(command: TelephonyCommand, tenantId?: string, issuedAt?: string): Promise<void> {
    if (command.vendor !== 'freeswitch' || command.telephonyNodeId !== this.telephonyNodeId) return;
    if (command.type === 'sip.registration.flush') {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(command.extension)) {
        throw new Error('invalid SIP extension');
      }
      if (!/^[A-Za-z0-9.-]{1,253}$/.test(command.sipDomain)) {
        throw new Error('invalid SIP domain');
      }
      await this.esl.command(
        `api sofia profile internal flush_inbound_reg ${command.extension}@${command.sipDomain}`,
      );
      return;
    }
    if (command.type === 'phone.line.revoke') {
      if (!/^p[0-9a-f]{32}$/.test(command.sipUsername))
        throw new Error('invalid Phone line identity');
      if (command.extension !== undefined && !/^[A-Za-z0-9_.-]{1,64}$/.test(command.extension)) {
        throw new Error('invalid SIP extension');
      }
      if (!/^[A-Za-z0-9.-]{1,253}$/.test(command.sipDomain)) {
        throw new Error('invalid SIP domain');
      }
      await this.esl.command(
        `api sofia profile internal flush_inbound_reg ${command.sipUsername}@${command.sipDomain}`,
      );
      // Phone originates tag every fork leg with dcontact_phone_target, so ringing and answered calls both end
      if (command.extension !== undefined) {
        await this.esl.command(
          `api hupall NORMAL_CLEARING dcontact_phone_target ${command.extension}@${command.sipDomain}`,
        );
      }
      return;
    }
    if (command.type === 'call.bridge') {
      const dialString = this.agentDialTemplate
        .replaceAll('{extension}', command.agentExtension)
        .replaceAll('{domain}', this.sipDomain);
      await this.esl.command(`api uuid_transfer ${command.callUuid} bridge:${dialString} inline`);
      return;
    }
    if (command.type === 'call.originate') {
      if (!this.voiceOriginate.enabled || !tenantId || !this.voiceOriginate.resolver) return;
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)
      ) {
        throw new Error('invalid tenant ID');
      }
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(command.agentExtension)) {
        throw new Error('invalid SIP extension');
      }
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          command.originationUuid,
        )
      ) {
        throw new Error('invalid origination UUID');
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(command.deliveryId)) {
        throw new Error('invalid delivery ID');
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(command.providerRequestKey)) {
        throw new Error('invalid provider request key');
      }
      const stale = issuedAt && Date.now() - Date.parse(issuedAt) > ORIGINATE_TTL_MS;
      if (stale || this.dropped.has(command.originationUuid)) {
        console.error('[telephony] voice originate dropped', {
          code: stale ? 'ORIGINATE_STALE' : 'ORIGINATE_CANCELLED',
        });
        this.refuse(command.originationUuid);
        return;
      }
      // #1359: on Solo the customer leg must stay on the FreeSWITCH directory (loopback sandbox customers), never a gateway
      // An empty value counts as unset. This must not throw: the command consumer has no DLQ, so a throw would be
      // retried forever and block the later commands of the partition. The command is dropped with a stable code
      const agentTemplate = this.agentDialTemplate.trim() || DEFAULT_DIAL_TEMPLATE;
      const targetTemplate = this.voiceOriginate.targetDialTemplate?.trim() || agentTemplate;
      if (this.telephonyNodeId === 'fs-solo' && targetTemplate !== DEFAULT_DIAL_TEMPLATE) {
        console.error('[telephony] voice originate dropped', {
          code: 'SOLO_CUSTOMER_LEG_TEMPLATE_REFUSED',
        });
        this.refuse(command.originationUuid);
        return;
      }
      const target = await this.voiceOriginate.resolver.resolve({
        tenantId,
        targetIdentityId: command.targetIdentityId,
      });
      if (!target || !/^1[0-9]{3}$/.test(target.extension)) {
        throw new Error('voice target is not an allowed internal extension');
      }
      const agentDialString = agentTemplate
        .replaceAll('{extension}', command.agentExtension)
        .replaceAll('{domain}', this.sipDomain);
      const targetDialString = targetTemplate
        .replaceAll('{extension}', target.extension)
        .replaceAll('{domain}', this.sipDomain);
      const codecVariable = this.voiceOriginate.codecString
        ? `,absolute_codec_string=${this.voiceOriginate.codecString}`
        : '';
      if (
        this.voiceOriginate.codecString &&
        !/^[A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)*$/.test(this.voiceOriginate.codecString)
      ) {
        throw new Error('invalid voice codec string');
      }
      // #1359: D-Phone rings showing the dialled number, named "Outbound" so it reads as an outgoing call. The
      // customer leg keeps the number it had before (`effective_caller_id_*` is what the bridge sends on)
      const callerVariables = `,origination_caller_id_number=${target.extension},origination_caller_id_name=Outbound,sip_h_DContact-Outbound=true,ignore_display_updates=true,effective_caller_id_number=0000000000,effective_caller_id_name=0000000000`;
      // before the command goes out: its result may come back before the call below returns
      this.remember(this.ran, command.originationUuid);
      await this.esl.command(
        `bgapi originate {origination_uuid=${command.originationUuid},dcontact_tenant_id=${tenantId},dcontact_delivery_id=${command.deliveryId},dcontact_provider_request_key=${command.providerRequestKey}${callerVariables}${codecVariable}}${agentDialString} &bridge(${targetDialString})`,
      );
      return;
    }
    if (command.type === 'call.cancel') {
      if (!this.voiceOriginate.enabled) return;
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          command.callUuid,
        )
      ) {
        throw new Error('invalid cancellation UUID');
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(command.deliveryId)) {
        throw new Error('invalid delivery ID');
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(command.providerRequestKey)) {
        throw new Error('invalid provider request key');
      }
      this.drop(command.callUuid);
      await this.esl.command(`api uuid_kill ${command.callUuid} ORIGINATOR_CANCEL`);
      return;
    }
    if (command.type === 'call.collect') {
      const prompt = command.prompt.trim().replaceAll(/\s+/g, '_');
      await this.esl.command(`api uuid_answer ${command.callUuid}`);
      await this.esl.command(`api uuid_broadcast ${command.callUuid} say:flite.slt:${prompt} aleg`);
      if (command.inputMode === 'VOICE') {
        await this.esl.command(
          `api uuid_broadcast ${command.callUuid} detect_speech:pocketsphinx aleg`,
        );
      }
      return;
    }
    if (command.type === 'recording.pause' || command.type === 'recording.resume') {
      await this.esl.command(
        `api uuid_record ${command.callUuid} ${command.type === 'recording.pause' ? 'pause' : 'resume'} ${command.recordingPath}`,
      );
      return;
    }
    if (command.type === 'recording.announce') {
      const announcement = command.announcement.trim().replaceAll(/\s+/g, '_');
      await this.esl.command(
        `api uuid_broadcast ${command.callUuid} say:flite.slt:${announcement} aleg`,
      );
      return;
    }
    if (command.type === 'recording.start') {
      // uuid_record reads RECORD_STEREO of the channel at start: STEREO = caller on the left / what the caller hears on the right
      // PER_LEG has no per-leg files yet, so it records mono mixed from both sides and sets false explicitly to guard against a value from the dialplan
      const stereo = command.channelLayout === 'STEREO' ? 'true' : 'false';
      await this.esl.command(`api uuid_setvar ${command.callUuid} RECORD_STEREO ${stereo}`);
      await this.esl.command(`api uuid_record ${command.callUuid} start ${command.recordingPath}`);
      return;
    }
    throw new Error(`unsupported telephony command ${(command as { type: string }).type}`);
  }
}
