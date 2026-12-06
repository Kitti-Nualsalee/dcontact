/**
 * #1126: the switch for dialing outside numbers (not `1xxx`) from callbacks and preview campaigns, per deployment.
 *
 * Off by default: only internal numbers are dialable, as in round one. When on, Telephony must have a route to
 * Kamailio (TELEPHONY_EXTERNAL_DIAL_TEMPLATE) and the platform operator turns outside calls on per tenant with
 * its caller ID and countries (#1129, Platform Console); Contact Governance is asked as before.
 */
export function resolveExternalDialing(env: NodeJS.ProcessEnv): boolean {
  const value = env.VOICE_EXTERNAL_DIALING;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('VOICE_EXTERNAL_DIALING must be "on" or "off"');
}
