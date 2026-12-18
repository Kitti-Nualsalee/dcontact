/** #1340 (B1): the switch for the CRM URL page and its API, per deployment. A saved template keeps nothing running when off. */
export function resolveCrmUrl(env: NodeJS.ProcessEnv): boolean {
  const value = env.CRM_URL;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('CRM_URL must be "on" or "off"');
}
