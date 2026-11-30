/**
 * #1086: the switch for outbound preview dialing, per deployment.
 *
 * Off by default: the campaign and Agent routes do not exist, the menu is not shown and no background round runs.
 */
export function resolveOutboundPreview(env: NodeJS.ProcessEnv): boolean {
  const value = env.OUTBOUND_PREVIEW;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('OUTBOUND_PREVIEW must be "on" or "off"');
}
