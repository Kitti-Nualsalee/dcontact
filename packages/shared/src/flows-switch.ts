/**
 * #1201: the switch for flows (ADR-042), per deployment; the API and Telephony read the same value.
 *
 * Off by default: the authoring routes do not exist, and chats and calls never enter a flow, even on an
 * entry point that is bound to one. A tenant still has to publish a flow and bind an entry point to it.
 */
export function resolveFlows(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.FLOWS;
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  // a misspelled value must not be silently interpreted as on or off
  throw new Error('FLOWS must be "on" or "off"');
}
