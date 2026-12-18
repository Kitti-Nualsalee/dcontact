/** the error shown after "stop taking work": a stop that succeeded clears an earlier failure */
export function nextStopError(
  previous: string | undefined,
  released: boolean,
  holdsLease: boolean,
  busy: boolean,
): string | undefined {
  if (released) return undefined;
  if (!holdsLease) return previous;
  return busy ? 'WORK_SESSION_BUSY' : 'STOP_FAILED';
}
