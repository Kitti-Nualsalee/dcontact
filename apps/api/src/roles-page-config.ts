/** #1323: the switch for the roles and permissions page, per deployment; it only reads, so nothing else changes. */
export function resolveRolesPage(env: NodeJS.ProcessEnv): boolean {
  const value = env.ROLES_PAGE;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('ROLES_PAGE must be "on" or "off"');
}
