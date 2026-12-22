/** #1359: what the call is called; an own dial is not "on a call" until the customer answers */
export function callLabelKey(
  call: 'IDLE' | 'RINGING' | 'ACTIVE',
  outgoing: boolean,
  /** of an own dial, whether the customer answered; undefined when this app cannot know */
  connected: boolean | undefined,
) {
  const state = call === 'RINGING' ? 'RINGING' : 'ACTIVE';
  if (!outgoing) return `call.${state}` as const;
  if (state === 'RINGING') return 'call.OUTGOING_RINGING' as const;
  return connected === true
    ? ('call.OUTGOING_CONNECTED' as const)
    : connected === false
      ? ('call.OUTGOING_CALLING' as const)
      : ('call.OUTGOING_ACTIVE' as const);
}
