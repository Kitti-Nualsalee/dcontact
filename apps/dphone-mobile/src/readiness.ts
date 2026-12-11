/**
 * Whether this phone can take calls now, and the one thing in the way (#1113). #1112: a phone not selected for
 * customer work still takes the user's Phone number calls when the Phone line is registered.
 */
import type { DeviceSnapshot } from '../../../packages/device-protocol/src/client';

export type Readiness = { ready: true; phoneLine: boolean } | { ready: false; reason: string };

export function readiness(
  snapshot: Pick<DeviceSnapshot, 'connection' | 'stopReason' | 'attached' | 'sip' | 'microphone'>,
): Readiness {
  if (snapshot.connection !== 'ONLINE')
    return {
      ready: false,
      reason:
        snapshot.connection === 'STOPPED' && snapshot.stopReason
          ? `connection.stop.${snapshot.stopReason}`
          : `connection.${snapshot.connection}`,
    };
  if (snapshot.microphone === 'DENIED' || snapshot.microphone === 'MISSING')
    return { ready: false, reason: `mic.${snapshot.microphone}` };
  if (!snapshot.attached)
    return snapshot.sip === 'REGISTERED'
      ? { ready: true, phoneLine: true }
      : { ready: false, reason: 'attach.notAttached' };
  if (snapshot.sip !== 'REGISTERED') return { ready: false, reason: `sip.${snapshot.sip}` };
  return { ready: true, phoneLine: false };
}
