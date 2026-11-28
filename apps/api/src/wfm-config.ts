/**
 * #1073: the switch for WFM scheduling (W1), per deployment.
 *
 * Off by default: the planning and my-shifts routes do not exist.
 */
export function resolveWfmScheduling(env: NodeJS.ProcessEnv): boolean {
  const value = env.WFM_SCHEDULING;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('WFM_SCHEDULING must be "on" or "off"');
}
