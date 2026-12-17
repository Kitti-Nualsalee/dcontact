/**
 * #1321 (AM6): the switch for the configuration history page, per deployment.
 *
 * Off by default: the Console page and its route do not exist. Nothing is written either way, the modules keep their
 * own audits, so turning it on later shows the changes made before.
 */
export function resolveConfigHistory(env: NodeJS.ProcessEnv): boolean {
  const value = env.CONFIG_HISTORY;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('CONFIG_HISTORY must be "on" or "off"');
}
