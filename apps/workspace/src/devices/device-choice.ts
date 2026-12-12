import type { VoiceDevice } from './device-api.js';

/**
 * #1158 U3: the device the Agent picked on the start page. The server ties the attached device to the lease,
 * so a new lease (reload, end of work) starts with none — the browser remembers the pick and attaches it again.
 */
const DEVICE_KEY = 'dcontact.workspace.voiceDevice';

export function rememberedDeviceId(storage: () => Storage = () => localStorage): string | null {
  try {
    return storage().getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}

export function rememberDevice(
  deviceId: string,
  storage: () => Storage = () => localStorage,
): void {
  try {
    storage().setItem(DEVICE_KEY, deviceId);
  } catch {
    // if it cannot be remembered, the start page asks again next time
  }
}

/** a device that can carry the Agent's calls now: online (the server lists a simulator only where it is allowed) */
export function selectableDevice(device: VoiceDevice): boolean {
  return device.online;
}

/**
 * the device the start page preselects: the one already attached, else the remembered one, else the only
 * online device. Several online devices and no memory = the Agent chooses (no guess between two phones).
 */
export function preselectDevice(
  devices: readonly VoiceDevice[],
  remembered: string | null,
): string | undefined {
  const online = devices.filter(selectableDevice);
  const attached = online.find((device) => device.attached);
  if (attached) return attached.deviceId;
  if (remembered && online.some((device) => device.deviceId === remembered)) return remembered;
  return online.length === 1 ? online[0]!.deviceId : undefined;
}
