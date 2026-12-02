/**
 * Local state of D-Phone mobile (#1108) in Android's encrypted store (`expo-secure-store`, Keystore backed):
 * the refresh token, the setup from the QR, and the Hub device id per server and user.
 * Values are read once at start; writes go out in order in the background so the session stays synchronous.
 */
import * as SecureStore from 'expo-secure-store';
import type { TokenStore } from './session';
import { parseSetupCode, type MobileSetup } from './setup-code';

const KEYS = { refresh: 'refresh-token', setup: 'setup' } as const;

/** SecureStore keys allow only [A-Za-z0-9._-] */
function deviceKey(apiUrl: string, username: string): string {
  return `device.${Array.from(`${apiUrl}|${username}`)
    .map((char) => char.charCodeAt(0).toString(16).padStart(4, '0'))
    .join('')}`.slice(0, 200);
}

export class MobileStorage {
  private refresh: string | undefined;
  private setupValue: MobileSetup | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  async load(allowInsecureLoopback: boolean): Promise<void> {
    this.refresh = (await SecureStore.getItemAsync(KEYS.refresh)) ?? undefined;
    const setup = await SecureStore.getItemAsync(KEYS.setup);
    const parsed = setup ? parseSetupCode(setup, allowInsecureLoopback) : undefined;
    this.setupValue = parsed?.ok ? parsed.setup : undefined;
  }

  setup(): MobileSetup | undefined {
    return this.setupValue;
  }

  /** stores the setup as the same code the QR carried */
  saveSetup(setup: MobileSetup | undefined): void {
    this.setupValue = setup;
    this.write(() =>
      setup
        ? SecureStore.setItemAsync(
            KEYS.setup,
            JSON.stringify({
              t: 'dphone-setup',
              v: 1,
              api: setup.apiUrl,
              iss: setup.oidcIssuer,
              cid: setup.oidcClientId,
              u: setup.username,
            }),
          )
        : SecureStore.deleteItemAsync(KEYS.setup),
    );
  }

  tokens(): TokenStore {
    return {
      load: () => this.refresh,
      save: (token) => {
        this.refresh = token;
        this.write(() =>
          token
            ? SecureStore.setItemAsync(KEYS.refresh, token)
            : SecureStore.deleteItemAsync(KEYS.refresh),
        );
      },
    };
  }

  deviceId(apiUrl: string, username: string): Promise<string | null> {
    return SecureStore.getItemAsync(deviceKey(apiUrl, username));
  }

  setDeviceId(apiUrl: string, username: string, deviceId: string | null): void {
    const key = deviceKey(apiUrl, username);
    this.write(() =>
      deviceId ? SecureStore.setItemAsync(key, deviceId) : SecureStore.deleteItemAsync(key),
    );
  }

  private write(work: () => Promise<unknown>): void {
    this.writes = this.writes.then(work, work).catch(() => undefined);
  }
}
