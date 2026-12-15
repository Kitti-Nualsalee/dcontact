/** #1248: the telephone line of a managed call as a voice flow uses it: FreeSWITCH over ESL. */
import {
  WAITING_TOKEN,
  type ManagedVoiceFlowCall,
  type ManagedVoiceFlowEvent,
  type ManagedVoiceFlowPort,
} from '@d-contact/router';
import type { FreeSwitchEvent } from './freeswitch-normalizer.js';
import type { ManagedVoiceEslTransport } from './managed-voice-adapter.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const token = /^[a-z0-9.]{1,64}$/;
/** US ringing, as the caller heard before the call was answered */
const RINGING = 'tone_stream://%(2000,4000,440,480);loops=-1';
/** The files of a waiting call are repeated inside one playback, so a short clip does not cause constant events. */
const WAITING_FILES = 20;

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
      log(message: string, error?: unknown): void;
    },
  ) {}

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
    prompt: { token: string; clips: readonly string[] },
  ): Promise<'PLAYING' | 'UNPLAYABLE' | 'GONE'> {
    const files = await this.options.prompts.paths(call.tenantId, prompt.clips);
    if (!files.length) return 'UNPLAYABLE';
    return this.broadcast(call, prompt.token, fileList(files));
  }

  async wait(call: ManagedVoiceFlowCall, clips: readonly string[]): Promise<'PLAYING' | 'GONE'> {
    const files = clips.length ? await this.options.prompts.paths(call.tenantId, clips) : [];
    const rounds = files.length ? Math.max(1, Math.floor(WAITING_FILES / files.length)) : 0;
    return this.broadcast(
      call,
      WAITING_TOKEN,
      rounds ? fileList(Array.from({ length: rounds }, () => files).flat()) : RINGING,
    );
  }

  async stop(call: ManagedVoiceFlowCall): Promise<void> {
    await this.options.esl.request(`api uuid_break ${this.channel(call)} all`);
  }

  prepare(tenantId: string, clips: readonly string[]): void {
    void this.options.prompts
      .paths(tenantId, clips)
      .catch((error: unknown) => this.options.log('voice prompts not prepared', error));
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
    if (typeof value !== 'string') return undefined;
    try {
      return decodeURIComponent(value); // ESL encodes values: `#` arrives as `%23`
    } catch {
      return value;
    }
  };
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
