/**
 * #AM3: the switch for tenant dispositions, per deployment.
 *
 * Off by default: the Console page and its routes do not exist, and Agents see no choice list (clients
 * fall back to the two built-in outcomes). Wrap-up still accepts `dispositionId` either way, because
 * results already recorded with one must read the same after the switch goes off.
 */
export function resolveDispositions(env: NodeJS.ProcessEnv): boolean {
  const value = env.DISPOSITIONS;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('DISPOSITIONS must be "on" or "off"');
}
