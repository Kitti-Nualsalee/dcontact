/**
 * libwebrtc can report ICE gathering complete before Android has told it about any network; the candidates follow a
 * moment later. Answering in between sends SDP without an address for audio and FreeSWITCH drops the call at once.
 */
export const hasCandidate = (sdp: string | undefined): boolean =>
  sdp !== undefined && /^a=candidate:/m.test(sdp);

/**
 * resolves at once when the description has an address, else once one arrived and gathering settled, or after
 * `timeoutMs` (the call is then answered as it is)
 */
export async function candidatesReady(options: {
  sdp(): string | undefined;
  gathering(): boolean;
  timeoutMs: number;
  stepMs?: number;
}): Promise<void> {
  if (hasCandidate(options.sdp())) return;
  const step = options.stepMs ?? 50;
  let settled = 0;
  for (let waited = 0; waited < options.timeoutMs; waited += step) {
    await new Promise((resolve) => setTimeout(resolve, step));
    // two quiet looks in a row: candidates of one network arrive as a burst
    settled = hasCandidate(options.sdp()) && !options.gathering() ? settled + 1 : 0;
    if (settled === 2) return;
  }
}
