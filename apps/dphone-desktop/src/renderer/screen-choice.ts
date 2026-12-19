/** Which screen D-Phone desktop shows while a call and its wrap-up overlap (#1340). */
export interface ScreenInput {
  /** the SIP call of this device is not idle */
  callLive: boolean;
  /** the call is one of the user's own Phone number, not customer work */
  phoneCall: boolean;
  /** the wrap-up shown now, if any */
  wrapup: { kind: 'voice' | 'chat'; id: string } | undefined;
  /** the voice work in hand */
  interactionId: string | undefined;
}

/**
 * The server moved the customer's call to wrap-up (the customer hung up) while this device has not yet been told
 * by SIP that the call is over: the wrap-up comes at once instead of waiting for the BYE.
 */
export function customerLeft(input: ScreenInput): boolean {
  return (
    input.callLive &&
    !input.phoneCall &&
    input.wrapup?.kind === 'voice' &&
    input.wrapup.id === input.interactionId
  );
}

export const showCallScreen = (input: ScreenInput) => input.callLive && !customerLeft(input);

/** the wrap-up screen keeps an "end call" control while the line is still up (e.g. a consult leg still talking) */
export const wrapupNeedsHangup = (input: ScreenInput) => input.callLive && customerLeft(input);
