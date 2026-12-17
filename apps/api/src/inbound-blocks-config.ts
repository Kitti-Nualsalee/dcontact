/** #1327: the switch for the block list page and its API, per deployment. Rules already there keep working. */
export function resolveInboundBlocks(env: NodeJS.ProcessEnv): boolean {
  const value = env.INBOUND_BLOCKS;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('INBOUND_BLOCKS must be "on" or "off"');
}
