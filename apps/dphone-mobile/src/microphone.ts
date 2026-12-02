import { PermissionsAndroid, Platform } from 'react-native';
import type { DeviceMicrophoneState } from '../../../packages/device-protocol/src/protocol';

/** Android asks once; after "don't ask again" the Agent has to allow it in the system settings */
export async function microphoneState(ask: boolean): Promise<DeviceMicrophoneState> {
  if (Platform.OS !== 'android') return 'UNKNOWN';
  const permission = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
  if (await PermissionsAndroid.check(permission)) return 'READY';
  if (!ask) return 'DENIED';
  const result = await PermissionsAndroid.request(permission);
  return result === PermissionsAndroid.RESULTS.GRANTED ? 'READY' : 'DENIED';
}
