/**
 * #1100 (ADR-039): the switches of the Device Hub, per deployment.
 *
 * DEVICE_HUB=on exposes the device socket and the voice-device routes (off: 404 and no socket).
 * DEVICE_HUB_SIMULATOR=on also accepts `simulator` devices, and only when NODE_ENV is not production.
 */
function onOff(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error(`${name} must be "on" or "off"`);
}

export function resolveDeviceHub(env: NodeJS.ProcessEnv): {
  enabled: boolean;
  simulatorEnabled: boolean;
} {
  const enabled = onOff(env, 'DEVICE_HUB');
  const simulator = onOff(env, 'DEVICE_HUB_SIMULATOR');
  if (simulator && env.NODE_ENV === 'production')
    throw new Error('DEVICE_HUB_SIMULATOR must stay off in production');
  return { enabled, simulatorEnabled: enabled && simulator };
}
