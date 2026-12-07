type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

const KEY = 'dcontact.workspace.incomingPopup';

/** On unless the Agent turned it off in this browser; storage that cannot be read counts as on. */
export function readIncomingPopup(storage: () => KeyValueStorage): boolean {
  try {
    return storage().getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

export function writeIncomingPopup(storage: () => KeyValueStorage, on: boolean): void {
  try {
    storage().setItem(KEY, on ? 'on' : 'off');
  } catch {
    // not remembered; it still applies until the page is closed
  }
}
