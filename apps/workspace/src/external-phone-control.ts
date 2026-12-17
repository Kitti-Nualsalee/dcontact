/** `device-hub` (#1100, ADR-039): the Agent's D-Phone app holds the audio and the Workspace controls it through the server */
export type WorkspacePhoneControlMode =
  'browser' | 'external-simulator' | 'chrome-extension' | 'device-hub';

export function resolvePhoneControlMode(value: unknown): WorkspacePhoneControlMode {
  return value === 'external-simulator' || value === 'chrome-extension' || value === 'device-hub'
    ? value
    : 'browser';
}

/**
 * #1186 (ADR-041): a system with Device Hub always uses its controls, whatever the build says; the build only chooses
 * for a system without it. The simulator is a local build to try the controls and stays what it is.
 */
export function phoneControlModeFor(
  built: WorkspacePhoneControlMode,
  deviceHub: boolean,
): WorkspacePhoneControlMode {
  return deviceHub && built !== 'external-simulator' ? 'device-hub' : built;
}

/** `unreachable`: no answer came; `refused`: something answered, but not about Device Hub */
export type DeviceHubTrouble = 'unreachable' | 'refused';

/** whether the server has Device Hub on, or why it could not say: ask again then */
export async function askDeviceHub(
  send: () => Promise<Response>,
): Promise<boolean | DeviceHubTrouble> {
  const response = await send().catch(() => undefined);
  if (!response) return 'unreachable';
  // not an Agent, so no calls on any control
  if (response.status === 403) return false;
  const body = (await response.json().catch(() => undefined)) as
    { devices?: unknown; code?: unknown } | null | undefined;
  // without the Hub there is no such route; the Hub itself gives a code (an Agent it does not know)
  if (response.status === 404) return typeof body?.code === 'string';
  // a sign-in page of a proxy is a 200 too
  return response.ok && Array.isArray(body?.devices) ? true : 'refused';
}

/** Local control simulator only: never produces Interaction, SIP or routing events. */
export type ExternalPhonePhase = 'DISCONNECTED' | 'IDLE' | 'RINGING' | 'ACTIVE' | 'ENDED';
export type ExternalPhoneAction = 'connect' | 'incoming' | 'accept' | 'hangup' | 'disconnect';

export function reduceExternalPhone(
  phase: ExternalPhonePhase,
  action: ExternalPhoneAction,
): ExternalPhonePhase {
  if (action === 'disconnect') return 'DISCONNECTED';
  if (action === 'connect' && phase === 'DISCONNECTED') return 'IDLE';
  if (action === 'incoming' && (phase === 'IDLE' || phase === 'ENDED')) return 'RINGING';
  if (action === 'accept' && phase === 'RINGING') return 'ACTIVE';
  if (action === 'hangup' && (phase === 'RINGING' || phase === 'ACTIVE')) return 'ENDED';
  return phase;
}
