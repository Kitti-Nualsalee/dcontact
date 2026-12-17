/** The one thing that keeps this phone from taking calls, most basic first. */
import type { DeviceSnapshot } from '@d-contact/device-protocol/client';

export type Tone = 'ok' | 'warn' | 'bad' | 'idle';
export type Readiness =
  | 'STOPPED'
  | 'CONNECTING'
  | 'MIC'
  | 'CHECKING_MIC'
  | 'NOT_ATTACHED'
  /** #1112: not selected for customer work, but the Phone line is registered: Phone calls ring here */
  | 'PHONE_LINE'
  /** #1112: a Phone-only user whose tenant or account gives no Phone line: nothing here will ring */
  | 'NO_PHONE_LINE'
  | 'SIP_FAILED'
  | 'SIP'
  | 'READY';

type State = Pick<DeviceSnapshot, 'connection' | 'attached' | 'sip' | 'microphone' | 'phoneLine'>;

/** `agent: false` = a Phone line only: Workspace never selects this phone, so that is never what is missing */
export function readiness(state: State, options: { agent?: boolean } = {}): Readiness {
  if (state.connection === 'STOPPED') return 'STOPPED';
  if (state.connection !== 'ONLINE') return 'CONNECTING';
  if (state.microphone === 'DENIED' || state.microphone === 'MISSING') return 'MIC';
  if (options.agent === false) {
    if (state.phoneLine === false) return 'NO_PHONE_LINE';
    if (state.sip === 'FAILED') return 'SIP_FAILED';
    if (state.sip !== 'REGISTERED') return 'SIP';
    if (state.microphone !== 'READY') return 'CHECKING_MIC';
    return 'PHONE_LINE';
  }
  if (!state.attached)
    return state.sip === 'REGISTERED' && state.microphone === 'READY'
      ? 'PHONE_LINE'
      : 'NOT_ATTACHED';
  if (state.sip === 'FAILED') return 'SIP_FAILED';
  if (state.sip !== 'REGISTERED') return 'SIP';
  if (state.microphone !== 'READY') return 'CHECKING_MIC';
  return 'READY';
}

export function readinessTone(value: Readiness): Tone {
  if (value === 'READY' || value === 'PHONE_LINE') return 'ok';
  return value === 'STOPPED' ||
    value === 'MIC' ||
    value === 'SIP_FAILED' ||
    value === 'NO_PHONE_LINE'
    ? 'bad'
    : 'warn';
}

export function parts(state: State): Record<'hub' | 'workspace' | 'line' | 'mic', Tone> {
  return {
    hub: state.connection === 'ONLINE' ? 'ok' : state.connection === 'STOPPED' ? 'bad' : 'warn',
    workspace: state.attached ? 'ok' : 'warn',
    line:
      state.sip === 'REGISTERED'
        ? 'ok'
        : state.sip === 'FAILED'
          ? 'bad'
          : state.sip === 'REGISTERING'
            ? 'warn'
            : 'idle',
    mic: state.microphone === 'READY' ? 'ok' : state.microphone === 'UNKNOWN' ? 'idle' : 'bad',
  };
}
