/**
 * Notices that the audio of a call is gone for good, so a device whose signalling also dropped does not keep showing
 * a call that the far end already left (no BYE can reach it). No DOM or React Native dependency.
 */
export interface MediaConnection {
  readonly connectionState: string;
  addEventListener(type: 'connectionstatechange', listener: () => void): void;
  removeEventListener(type: 'connectionstatechange', listener: () => void): void;
}

/** how long audio may stay interrupted before the call counts as lost */
export const MEDIA_GRACE_MS = 15_000;

/** calls `dead` once when the media fails, or stays disconnected for `graceMs`; returns a stop function */
export function watchMedia(
  connection: MediaConnection,
  dead: () => void,
  graceMs = MEDIA_GRACE_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    connection.removeEventListener('connectionstatechange', check);
  };
  const finish = () => {
    stop();
    dead();
  };
  function check() {
    const state = connection.connectionState;
    if (state === 'failed') finish();
    else if (state === 'disconnected') timer ??= setTimeout(finish, graceMs);
    else {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  connection.addEventListener('connectionstatechange', check);
  check();
  return stop;
}
