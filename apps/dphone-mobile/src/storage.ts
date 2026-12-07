/**
 * Local state of D-Phone mobile (#1108) in Android's encrypted store (`expo-secure-store`, Keystore backed):
 * the refresh token, the setup from the QR, and the Hub device id per server and user.
 * Values are read once at start; writes go out in order in the background so the session stays synchronous. A
 * write still in the queue when Android kills the app is lost: the next start then presents an older refresh token,
 * Keycloak sees a reuse and the Agent signs in again (safe, only inconvenient).
 *
 * The refresh token is kept per issuer and client, so a token of one server is never sent to another.
 */
import * as SecureStore from 'expo-secure-store';
import type { TokenStore } from './session';
import { parseCallLog, type CallRecord } from '../../../packages/device-protocol/src/call-log';
import { DEFAULT_PREFERENCES, parsePreferences, type Preferences } from './preferences';
import { parseSetupCode, type MobileSetup } from './setup-code';

const SETUP_KEY = 'setup';
const PREFS_KEY = 'prefs';

/** SecureStore keys allow only [A-Za-z0-9._-]: a readable prefix plus a hex form of the value */
function key(prefix: string, value: string): string {
  return `${prefix}.${Array.from(value)
    .map((char) => char.charCodeAt(0).toString(16).padStart(4, '0'))
    .join('')}`.slice(0, 250);
}
const refreshKey = (setup: MobileSetup) =>
  key('refresh', `${setup.oidcIssuer}|${setup.oidcClientId}`);
const deviceKey = (apiUrl: string, username: string) => key('device', `${apiUrl}|${username}`);
const callsKey = (apiUrl: string, username: string) => key('calls', `${apiUrl}|${username}`);
const leaseKey = (apiUrl: string, username: string) => key('lease', `${apiUrl}|${username}`);

export class MobileStorage {
  private refresh: string | undefined;
  private setupValue: MobileSetup | undefined;
  private prefs: Preferences = DEFAULT_PREFERENCES;
  private writes: Promise<unknown> = Promise.resolve();

  async load(allowInsecureLoopback: boolean): Promise<void> {
    this.prefs = parsePreferences(await SecureStore.getItemAsync(PREFS_KEY));
    const setup = await SecureStore.getItemAsync(SETUP_KEY);
    const parsed = setup ? parseSetupCode(setup, allowInsecureLoopback) : undefined;
    this.setupValue = parsed?.ok ? parsed.setup : undefined;
    this.refresh = this.setupValue
      ? ((await SecureStore.getItemAsync(refreshKey(this.setupValue))) ?? undefined)
      : undefined;
  }

  setup(): MobileSetup | undefined {
    return this.setupValue;
  }

  /** stores the setup as the same code the QR carried */
  saveSetup(setup: MobileSetup | undefined): void {
    this.setupValue = setup;
    // a new server starts without a session; its own token, if any, is read by the next start
    this.refresh = undefined;
    this.write(() =>
      setup
        ? SecureStore.setItemAsync(
            SETUP_KEY,
            JSON.stringify({
              t: 'dphone-setup',
              v: 1,
              api: setup.apiUrl,
              iss: setup.oidcIssuer,
              cid: setup.oidcClientId,
              u: setup.username,
            }),
          )
        : SecureStore.deleteItemAsync(SETUP_KEY),
    );
  }

  /** the token store of one setup: tokens of another issuer are neither read nor overwritten */
  tokens(setup: MobileSetup): TokenStore {
    const storeKey = refreshKey(setup);
    const current = () => this.setupValue && refreshKey(this.setupValue) === storeKey;
    return {
      load: () => (current() ? this.refresh : undefined),
      save: (token) => {
        if (current()) this.refresh = token;
        this.write(() =>
          token ? SecureStore.setItemAsync(storeKey, token) : SecureStore.deleteItemAsync(storeKey),
        );
      },
    };
  }

  /** reads after the queued writes, so a just-forgotten id is not read back */
  async deviceId(apiUrl: string, username: string): Promise<string | null> {
    await this.writes;
    return SecureStore.getItemAsync(deviceKey(apiUrl, username));
  }

  setDeviceId(apiUrl: string, username: string, deviceId: string | null): void {
    const key = deviceKey(apiUrl, username);
    this.write(() =>
      deviceId ? SecureStore.setItemAsync(key, deviceId) : SecureStore.deleteItemAsync(key),
    );
  }

  /** theme, language and vibration (#1113); read at start together with the setup */
  preferences(): Preferences {
    return this.prefs;
  }

  savePreferences(next: Preferences): void {
    this.prefs = next;
    this.write(() => SecureStore.setItemAsync(PREFS_KEY, JSON.stringify(next)));
  }

  /** calls this phone rang for, per server and user (#1113) */
  async callLog(apiUrl: string, username: string): Promise<CallRecord[]> {
    await this.writes;
    return parseCallLog(await SecureStore.getItemAsync(callsKey(apiUrl, username)));
  }

  /** the work session lease this phone last held (#1115): after a restart the app knows the holder is itself */
  async lastLease(apiUrl: string, username: string): Promise<string | null> {
    await this.writes;
    return SecureStore.getItemAsync(leaseKey(apiUrl, username));
  }

  saveLastLease(apiUrl: string, username: string, leaseId: string | null): void {
    const key = leaseKey(apiUrl, username);
    this.write(() =>
      leaseId ? SecureStore.setItemAsync(key, leaseId) : SecureStore.deleteItemAsync(key),
    );
  }

  saveCallLog(apiUrl: string, username: string, log: readonly CallRecord[] | null): void {
    const key = callsKey(apiUrl, username);
    this.write(() =>
      log && log.length > 0
        ? SecureStore.setItemAsync(key, JSON.stringify(log))
        : SecureStore.deleteItemAsync(key),
    );
  }

  private write(work: () => Promise<unknown>): void {
    this.writes = this.writes.then(work, work).catch(() => undefined);
  }
}
