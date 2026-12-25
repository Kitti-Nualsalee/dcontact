/** #1248: the telephone line of a managed call as a voice flow uses it: FreeSWITCH over ESL. */
import {
  WAITING_TOKEN,
  type ManagedVoiceFlowCall,
  type ManagedVoiceFlowEvent,
  type ManagedVoiceFlowPort,
} from '@d-contact/router';
import type { FreeSwitchEvent } from './freeswitch-normalizer.js';
import { WAITING_SOUND, type ManagedVoiceEslTransport } from './managed-voice-adapter.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const token = /^[a-z0-9.]{1,64}$/;
/** The files of a waiting call are repeated inside one playback, so a short clip does not cause constant events. */
const WAITING_FILES = 20;
/** #1365 a bot's leg nobody joins or ends (a lost event, a restart) ends by itself after a voice BOT session (900 s) */
const BOT_PARK_TIMEOUT_SEC = 960;
/**
 * a bot's leg that answered ends after this long whatever happens: park_timeout holds only while it is parked, and a
 * leg joined to the caller would stay up (and cost the trunk) if the flow lost track of it. Above the 900 s session limit
 */
export const BOT_MAX_TALK_SEC = 960;
/** #1372 6d a call handed to an outside number has no flow behind it any more; this only bounds a line left open */
export const TRANSFER_MAX_TALK_SEC = 4 * 60 * 60;
/** #1372 6d an answered outside leg waits this long to be joined (the router joins it on the answer) */
const TRANSFER_PARK_TIMEOUT_SEC = 30;
/** #1372 6c the tone after the prompt of a message: speak now */
export const VOICEMAIL_TONE = 'tone_stream://%(500,0,800)';

export interface VoiceFlowPromptSource {
  paths(tenantId: string, clips: readonly string[]): Promise<string[]>;
}

export class VoiceFlowLine implements ManagedVoiceFlowPort {
  constructor(
    private readonly options: {
      esl: ManagedVoiceEslTransport;
      prompts: VoiceFlowPromptSource;
      /** checks that the channel belongs to the tenant and marks it as this call */
      bindCaller(tenantId: string, callUuid: string): Promise<void>;
      /** #1365 the tenant's outside route to a voice bot; undefined = the bot cannot be called */
      botRoute?(
        tenantId: string,
        number: string,
      ): Promise<{ dialString: string; variables: Record<string, string> } | undefined>;
      /**
       * #1372 6c the path FreeSWITCH writes the message to, its directory made; undefined = messages cannot be
       * recorded on this node
       */
      voicemailFile?(tenantId: string, voicemailId: string): Promise<string>;
      log(message: string, error?: unknown): void;
    },
  ) {}

  /** #1365 the bots' legs this process placed, by leg, with the call each one belongs to */
  private readonly bots = new Map<string, ManagedVoiceFlowCall>();
  /** #1365 the bot's leg each caller is joined to, by caller */
  private readonly bridged = new Map<string, string>();

  async exists(call: ManagedVoiceFlowCall): Promise<boolean> {
    const value = (await this.options.esl.request(`api uuid_exists ${this.channel(call)}`)).trim();
    if (value !== 'true' && value !== 'false') throw new Error('VOICE_FLOW_PROBE_UNCONFIRMED');
    return value === 'true';
  }

  async answer(call: ManagedVoiceFlowCall): Promise<'DONE' | 'GONE'> {
    const channel = this.channel(call);
    return this.logged('answer', call, async () => {
      await this.options.bindCaller(call.tenantId, channel);
      // by default a `*` stops a prompt; only the flow decides that
      await this.options.esl.request(`api uuid_setvar ${channel} playback_terminators none`);
      return this.accepted(call, `api uuid_answer ${channel}`, 'DONE');
    });
  }

  async play(
    call: ManagedVoiceFlowCall,
    prompt: { token: string; clips: readonly string[]; tone?: boolean },
  ): Promise<'PLAYING' | 'UNPLAYABLE' | 'GONE'> {
    const files = prompt.clips.length
      ? await this.options.prompts.paths(call.tenantId, prompt.clips)
      : [];
    if (prompt.tone) files.push(VOICEMAIL_TONE);
    if (!files.length) return 'UNPLAYABLE';
    return this.broadcast(call, prompt.token, fileList(files));
  }

  /**
   * #1372 6c records the caller into the file of the message, at most `maxSec` seconds. A media bug (uuid_record),
   * so the line stays with the flow: keys still reach it and the recording ends with the call
   */
  async recordVoicemail(
    call: ManagedVoiceFlowCall,
    voicemail: { voicemailId: string; maxSec: number },
  ): Promise<'RECORDING' | 'GONE'> {
    if (
      !uuid.test(voicemail.voicemailId) ||
      !Number.isInteger(voicemail.maxSec) ||
      voicemail.maxSec < 1 ||
      voicemail.maxSec > 600
    )
      throw new Error('VOICE_FLOW_INVALID_VOICEMAIL');
    const fileOf = this.options.voicemailFile;
    if (!fileOf) throw new Error('VOICE_FLOW_VOICEMAIL_UNAVAILABLE');
    const channel = this.channel(call);
    return this.logged('record voicemail', call, async () => {
      const file = await fileOf(call.tenantId, voicemail.voicemailId);
      // one channel of what the caller says only; uuid_record reads these when it starts, and READ_ONLY is
      // cleared after so the recording of a later Agent conversation on this channel still has both sides
      await this.options.esl.request(`api uuid_setvar ${channel} RECORD_STEREO false`);
      await this.options.esl.request(`api uuid_setvar ${channel} RECORD_READ_ONLY true`);
      try {
        return await this.accepted(
          call,
          `api uuid_record ${channel} start ${file} ${voicemail.maxSec}`,
          'RECORDING',
        );
      } finally {
        await this.options.esl.request(`api uuid_setvar ${channel} RECORD_READ_ONLY`);
      }
    });
  }

  async stopVoicemail(call: ManagedVoiceFlowCall, voicemailId: string): Promise<void> {
    if (!uuid.test(voicemailId)) throw new Error('VOICE_FLOW_INVALID_VOICEMAIL');
    const fileOf = this.options.voicemailFile;
    if (!fileOf) return;
    const channel = this.channel(call);
    await this.logged('stop voicemail', call, async () => {
      await this.options.esl.request(
        `api uuid_record ${channel} stop ${await fileOf(call.tenantId, voicemailId)}`,
      );
    });
  }

  async wait(call: ManagedVoiceFlowCall, clips: readonly string[]): Promise<'PLAYING' | 'GONE'> {
    const files = clips.length ? await this.options.prompts.paths(call.tenantId, clips) : [];
    const rounds = files.length ? Math.max(1, Math.floor(WAITING_FILES / files.length)) : 0;
    return this.broadcast(
      call,
      WAITING_TOKEN,
      rounds ? fileList(Array.from({ length: rounds }, () => files).flat()) : WAITING_SOUND,
    );
  }

  async stop(call: ManagedVoiceFlowCall): Promise<void> {
    await this.options.esl.request(`api uuid_break ${this.channel(call)} all`);
  }

  /**
   * #1365 calls the bot over the tenant's outside route. The leg parks when it answers; the flow then joins the
   * caller to it (`bridgeBot`). The SIP call carries only the session id; the data went to the bot over HTTP.
   */
  async dialBot(
    call: ManagedVoiceFlowCall,
    bot: { legUuid: string; sessionId: string; number: string; ringSec: number },
  ): Promise<'DIALING' | 'UNAVAILABLE' | 'GONE'> {
    const channel = this.channel(call);
    if (
      !uuid.test(bot.legUuid) ||
      !uuid.test(bot.sessionId) ||
      !Number.isInteger(bot.ringSec) ||
      bot.ringSec < 1 ||
      bot.ringSec > 300
    )
      throw new Error('VOICE_FLOW_INVALID_BOT');
    return this.logged('dial bot', call, async () => {
      // noted before the caller is checked, so a caller who leaves meanwhile takes the leg along (callerGone)
      this.bots.set(bot.legUuid, call);
      if (!(await this.exists(call))) {
        this.bots.delete(bot.legUuid);
        return 'GONE';
      }
      if (await this.legExists(bot.legUuid)) return 'DIALING';
      const route = await this.options.botRoute?.(call.tenantId, bot.number);
      if (!route) {
        this.bots.delete(bot.legUuid);
        return 'UNAVAILABLE';
      }
      const variables = {
        ...route.variables,
        origination_uuid: bot.legUuid,
        originate_timeout: String(bot.ringSec),
        'sip_h_X-DContact-Session': bot.sessionId,
        // the bridge would otherwise send the caller's number to the bot in a display update (#1298)
        ignore_display_updates: 'true',
        park_timeout: String(BOT_PARK_TIMEOUT_SEC),
        execute_on_answer: `'sched_hangup +${BOT_MAX_TALK_SEC} ALLOTTED_TIMEOUT'`,
        // marks the leg as the bot of this caller: its events go to the flow only (main.ts)
        dcontact_bot_call: channel,
      };
      const reply = (
        await this.options.esl.request(
          `bgapi originate {${Object.entries(variables)
            .map(([name, value]) => `${name}=${value}`)
            .join(',')}}${route.dialString} &park()`,
        )
      ).trim();
      if (reply.startsWith('+OK')) return 'DIALING';
      this.bots.delete(bot.legUuid);
      return 'UNAVAILABLE';
    });
  }

  /**
   * #1372 6d calls an outside number a TRANSFER step hands the caller to, over the tenant's outside route and with
   * the tenant's caller ID. Its answer and end are reported like a bot's leg (`bot.leg`); the router then joins it.
   */
  async dialTransfer(
    call: ManagedVoiceFlowCall,
    transfer: { legUuid: string; number: string; ringSec: number },
  ): Promise<'DIALING' | 'UNAVAILABLE' | 'GONE'> {
    const channel = this.channel(call);
    if (
      !uuid.test(transfer.legUuid) ||
      !Number.isInteger(transfer.ringSec) ||
      transfer.ringSec < 1 ||
      transfer.ringSec > 300
    )
      throw new Error('VOICE_FLOW_INVALID_TRANSFER');
    return this.logged('dial transfer', call, async () => {
      this.bots.set(transfer.legUuid, call);
      if (!(await this.exists(call))) {
        this.bots.delete(transfer.legUuid);
        return 'GONE';
      }
      if (await this.legExists(transfer.legUuid)) return 'DIALING';
      // the same route an Agent's outside call takes: the number and the tenant's countries are checked there
      const route = await this.options.botRoute?.(call.tenantId, transfer.number);
      if (!route) {
        this.bots.delete(transfer.legUuid);
        return 'UNAVAILABLE';
      }
      const variables = {
        ...route.variables,
        origination_uuid: transfer.legUuid,
        originate_timeout: String(transfer.ringSec),
        ignore_display_updates: 'true',
        park_timeout: String(TRANSFER_PARK_TIMEOUT_SEC),
        execute_on_answer: `'sched_hangup +${TRANSFER_MAX_TALK_SEC} ALLOTTED_TIMEOUT'`,
        // its events go to the flow only, as a bot's leg (main.ts)
        dcontact_bot_call: channel,
      };
      const reply = (
        await this.options.esl.request(
          `bgapi originate {${Object.entries(variables)
            .map(([name, value]) => `${name}=${value}`)
            .join(',')}}${route.dialString} &park()`,
        )
      ).trim();
      if (reply.startsWith('+OK')) return 'DIALING';
      this.bots.delete(transfer.legUuid);
      return 'UNAVAILABLE';
    });
  }

  /**
   * #1372 6d the outside number answered: the caller is joined to it for good. Unlike a bot's, the caller does not
   * park when that leg ends: the call is over.
   */
  async joinTransfer(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean> {
    const channel = this.channel(call);
    if (!uuid.test(legUuid)) throw new Error('VOICE_FLOW_INVALID_TRANSFER');
    return this.logged('join transfer', call, async () => {
      await this.options.esl.request(`api uuid_setvar ${channel} park_after_bridge`);
      await this.options.esl.request(`api uuid_setvar ${channel} uuid_bridge_park_on_cancel`);
      await this.options.esl.request(`api uuid_setvar ${channel} hangup_after_bridge true`);
      await this.stop(call);
      const reply = (
        await this.options.esl.request(`api uuid_bridge ${channel} ${legUuid}`)
      ).trim();
      return reply.startsWith('+OK');
    });
  }

  /** #1372 6d whether the outside leg is joined to the caller; a leg that is gone is not */
  async transferJoined(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean> {
    const channel = this.channel(call);
    if (!uuid.test(legUuid)) throw new Error('VOICE_FLOW_INVALID_TRANSFER');
    return this.logged('check transfer', call, async () => {
      const reply = (
        await this.options.esl.request(`api uuid_getvar ${legUuid} bridge_uuid`)
      ).trim();
      if (reply === channel) return true;
      // no such channel, or not joined; anything else (a lost connection) throws from the request
      if (reply.startsWith('-ERR') || reply === '_undef_' || uuid.test(reply) || reply === '')
        return false;
      throw new Error('VOICE_FLOW_TRANSFER_UNKNOWN');
    });
  }

  /** #1365 the bot answered: the caller hears it. The caller parks again when the bot's leg ends. */
  async bridgeBot(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean> {
    const channel = this.channel(call);
    if (!uuid.test(legUuid)) throw new Error('VOICE_FLOW_INVALID_BOT');
    return this.logged('bridge bot', call, async () => {
      // the caller parks when the bot leaves, also when the bot's leg goes while being joined
      await this.options.esl.request(`api uuid_setvar ${channel} park_after_bridge true`);
      await this.options.esl.request(`api uuid_setvar ${channel} uuid_bridge_park_on_cancel true`);
      this.bridged.set(channel, legUuid);
      await this.stop(call);
      const reply = (
        await this.options.esl.request(`api uuid_bridge ${channel} ${legUuid}`)
      ).trim();
      return reply.startsWith('+OK');
    });
  }

  /** #1365 ends the bot's leg; an end that already happened is no error */
  async hangupBot(call: ManagedVoiceFlowCall, legUuid: string): Promise<void> {
    if (!uuid.test(legUuid)) throw new Error('VOICE_FLOW_INVALID_BOT');
    await this.logged('hang up bot', call, async () => {
      await this.options.esl.request(`api uuid_kill ${legUuid}`);
    });
  }

  /** #1365 whether the bot's leg is still up */
  async botAlive(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean> {
    if (!uuid.test(legUuid)) throw new Error('VOICE_FLOW_INVALID_BOT');
    return this.logged('check bot', call, () => this.legExists(legUuid));
  }

  /** #1365 the bot's leg ended: the caller keeps its own end again (park_after_bridge was only for the bot) */
  async botEnded(call: ManagedVoiceFlowCall, legUuid: string): Promise<void> {
    this.bots.delete(legUuid);
    // only the leg the caller was joined to: the adapter reads park_after_bridge as the hold of an Agent's call
    const channel = this.channel(call);
    if (this.bridged.get(channel) !== legUuid) return;
    this.bridged.delete(channel);
    if (!(await this.exists(call))) return;
    await this.options.esl.request(`api uuid_setvar ${channel} park_after_bridge`);
    await this.options.esl.request(`api uuid_setvar ${channel} uuid_bridge_park_on_cancel`);
  }

  /** #1365 a bot's leg that answered for a caller this process does not hold (gone, or before a restart) */
  async strayBot(legUuid: string): Promise<void> {
    if (!uuid.test(legUuid)) return;
    this.bots.delete(legUuid);
    await this.options.esl.request(`api uuid_kill ${legUuid}`);
  }

  /** #1365 the caller is gone: its bot's leg goes with it */
  async callerGone(callUuid: string): Promise<void> {
    this.bridged.delete(callUuid);
    for (const [legUuid, call] of [...this.bots])
      if (call.callUuid === callUuid) {
        this.bots.delete(legUuid);
        await this.options.esl.request(`api uuid_kill ${legUuid}`).catch(() => undefined);
      }
  }

  prepare(tenantId: string, clips: readonly string[]): void {
    void this.options.prompts
      .paths(tenantId, clips)
      .catch((error: unknown) => this.options.log('voice prompts not prepared', error));
  }

  private async legExists(legUuid: string) {
    return (await this.options.esl.request(`api uuid_exists ${legUuid}`)).trim() === 'true';
  }

  private channel(call: ManagedVoiceFlowCall) {
    if (!uuid.test(call.callUuid)) throw new Error('VOICE_FLOW_INVALID_CALL');
    return call.callUuid;
  }

  /** Stops what plays and starts the new sound; the token comes back on its PLAYBACK_STOP event. */
  private broadcast(call: ManagedVoiceFlowCall, name: string, sound: string) {
    if (!token.test(name)) throw new Error('VOICE_FLOW_INVALID_TOKEN');
    return this.logged('play', call, async () => {
      await this.stop(call);
      return this.accepted(
        call,
        `api uuid_broadcast ${this.channel(call)} playback::{dcontact_play=${name}}${sound} aleg`,
        'PLAYING',
      );
    });
  }

  private async accepted<Result extends string>(
    call: ManagedVoiceFlowCall,
    command: string,
    result: Result,
  ): Promise<Result | 'GONE'> {
    const reply = (await this.options.esl.request(command)).trim();
    if (reply.startsWith('+OK')) return result;
    if (!(await this.exists(call))) return 'GONE';
    throw new Error(`VOICE_FLOW_COMMAND_REFUSED: ${reply.slice(0, 120)}`);
  }

  /** Every step can be repeated without harm, so a lost ESL connection gets a second try. */
  private async logged<Result>(
    step: string,
    call: ManagedVoiceFlowCall,
    work: () => Promise<Result>,
  ): Promise<Result> {
    try {
      return await work().catch(work);
    } catch (error) {
      this.options.log(`voice flow ${step} failed on call ${call.callUuid}`, error);
      throw error;
    }
  }
}

function fileList(files: readonly string[]) {
  return files.length === 1 ? files[0]! : `file_string://${files.join('!')}`;
}

/** A key or the end of a sound on a call in a flow; undefined for every other event. */
export function normalizeVoiceFlowEvent(
  source: FreeSwitchEvent,
  call: ManagedVoiceFlowCall,
): ManagedVoiceFlowEvent | undefined {
  const text = (name: string) => {
    const value = (source as Record<string, unknown>)[name];
    return typeof value === 'string' ? value : undefined;
  };
  // #1365 the bot's own leg: only its answer and its end; a key the bot sends is not the caller's
  if (text('variable_dcontact_bot_call') !== undefined) {
    const legUuid = text('Unique-ID');
    if (!legUuid || !uuid.test(legUuid)) return undefined;
    if (source['Event-Name'] === 'CHANNEL_ANSWER')
      return { ...call, type: 'bot.leg', legUuid, state: 'answered' };
    if (source['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE')
      return { ...call, type: 'bot.leg', legUuid, state: 'ended' };
    return undefined;
  }
  if (source['Event-Name'] === 'DTMF') {
    const digit = text('DTMF-Digit');
    if (digit === undefined) return undefined;
    // unique per FreeSWITCH process, so an event read twice counts once
    const inputId = `${text('Core-UUID') ?? ''}:${text('Event-Sequence') ?? text('Event-Date-Timestamp') ?? ''}`;
    return { ...call, type: 'digit', inputId, digit };
  }
  if (source['Event-Name'] === 'PLAYBACK_STOP') {
    const name = text('dcontact_play');
    if (!name || !token.test(name)) return undefined;
    return {
      ...call,
      type: 'playback.ended',
      token: name,
      completed: text('Playback-Status') === 'done',
    };
  }
  return undefined;
}
