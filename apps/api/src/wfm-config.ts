/**
 * #1073: the switch for WFM scheduling (W1), per deployment.
 *
 * Off by default: the planning and my-shifts routes do not exist.
 */
export function resolveWfmScheduling(env: NodeJS.ProcessEnv): boolean {
  return onOff(env, 'WFM_SCHEDULING');
}

/**
 * #1202: the switch for the live board, planning groups and exceptions (W3). Needs WFM_SCHEDULING too: the
 * board reads published shifts. Off by default; the WFM service process reads the same variable to tick.
 */
export function resolveWfmRta(env: NodeJS.ProcessEnv): boolean {
  const on = onOff(env, 'WFM_RTA');
  if (on && !resolveWfmScheduling(env)) throw new Error('WFM_RTA=on needs WFM_SCHEDULING=on');
  return on;
}

function onOff(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error(`${name} must be "on" or "off"`);
}
