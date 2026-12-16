/**
 * #1267 (ADR-043): the switch for transferring calls, per deployment.
 *
 * Off by default: the Agent routes do not exist and the Workspace shows no button. Turn it on only after Telephony and
 * Router of the same release run everywhere, because they carry the transfer out.
 */
export function resolveCallTransfer(env: NodeJS.ProcessEnv): boolean {
  const value = env.CALL_TRANSFER;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('CALL_TRANSFER must be "on" or "off"');
}
