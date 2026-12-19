/**
 * Local state of D-Phone desktop in the app's user data folder (#1106).
 *
 * - `settings.json`: language, theme, audio devices, open-at-login and the deviceId the Hub assigned, per API origin
 * - `session.bin`: the refresh token encrypted with the OS keychain (`safeStorage`: Keychain on macOS, DPAPI on
 *   Windows). When the OS offers no encryption the token stays in memory only and the user signs in each start.
 *
 * The token is decrypted once by `loadSession()` at start; afterwards reads come from memory and writes are
 * encrypted and written in order in the background, so the OIDC session stays synchronous.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppSettings, Theme } from '../shared/bridge';
import { DEFAULT_LOCALE, isLocale } from '../shared/i18n';
import type { RefreshTokenStore } from './oidc';

export interface Encryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

interface StoredSettings extends AppSettings {
  devices: Record<string, string>;
  /** the work session lease this app held, per API origin and user (#1340) */
  leases: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isTheme = (value: unknown): value is Theme => value === 'dark' || value === 'light';
const isAudioId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 256;

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export class LocalStorage {
  private settings: StoredSettings;
  private memoryToken: string | undefined;
  private encryptionAvailable = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly folder: string,
    private readonly encryption: Encryption,
    defaults: AppSettings,
  ) {
    mkdirSync(folder, { recursive: true });
    const raw = readJson(this.path('settings.json'));
    const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const devices: Record<string, string> = {};
    if (typeof value.devices === 'object' && value.devices !== null) {
      for (const [origin, id] of Object.entries(value.devices as Record<string, unknown>)) {
        if (typeof id === 'string' && UUID.test(id)) devices[origin] = id;
      }
    }
    const leases: Record<string, string> = {};
    if (typeof value.leases === 'object' && value.leases !== null) {
      for (const [key, id] of Object.entries(value.leases as Record<string, unknown>)) {
        if (typeof id === 'string' && UUID.test(id)) leases[key] = id;
      }
    }
    this.settings = {
      locale: isLocale(value.locale) ? value.locale : (defaults.locale ?? DEFAULT_LOCALE),
      openAtLogin:
        typeof value.openAtLogin === 'boolean' ? value.openAtLogin : defaults.openAtLogin,
      theme: isTheme(value.theme) ? value.theme : defaults.theme,
      audioInput: isAudioId(value.audioInput) ? value.audioInput : defaults.audioInput,
      audioOutput: isAudioId(value.audioOutput) ? value.audioOutput : defaults.audioOutput,
      devices,
      leases,
    };
  }

  /** `config.json` written by the administrator or installer; never written by the app */
  readConfigFile(): unknown {
    return readJson(this.path('config.json'));
  }

  appSettings(): AppSettings {
    const { locale, openAtLogin, theme, audioInput, audioOutput } = this.settings;
    return { locale, openAtLogin, theme, audioInput, audioOutput };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    if (patch.locale !== undefined && isLocale(patch.locale)) this.settings.locale = patch.locale;
    if (typeof patch.openAtLogin === 'boolean') this.settings.openAtLogin = patch.openAtLogin;
    if (isTheme(patch.theme)) this.settings.theme = patch.theme;
    if (isAudioId(patch.audioInput)) this.settings.audioInput = patch.audioInput;
    if (isAudioId(patch.audioOutput)) this.settings.audioOutput = patch.audioOutput;
    this.flush();
    return this.appSettings();
  }

  deviceId(apiOrigin: string): string | undefined {
    return this.settings.devices[apiOrigin];
  }

  setDeviceId(apiOrigin: string, deviceId: string): void {
    if (!UUID.test(deviceId)) return;
    this.settings.devices[apiOrigin] = deviceId.toLowerCase();
    this.flush();
  }

  forgetDevice(apiOrigin: string): void {
    delete this.settings.devices[apiOrigin];
    this.flush();
  }

  ownLease(key: string): string | undefined {
    return this.settings.leases[key];
  }

  setOwnLease(key: string, leaseId: string | null): void {
    if (leaseId === null) delete this.settings.leases[key];
    else if (UUID.test(leaseId)) this.settings.leases[key] = leaseId.toLowerCase();
    else return;
    this.flush();
  }

  /** decrypts the stored refresh token once; call before the OIDC session restores */
  async loadSession(): Promise<void> {
    this.encryptionAvailable = await this.encryption
      .isAsyncEncryptionAvailable()
      .catch(() => false);
    if (!this.encryptionAvailable) return;
    try {
      const { result, shouldReEncrypt } = await this.encryption.decryptStringAsync(
        await readFile(this.path('session.bin')),
      );
      this.memoryToken = result;
      if (shouldReEncrypt) this.persist(result);
    } catch {
      this.memoryToken = undefined;
    }
  }

  /** resolves when every queued write has reached the disk */
  flushed(): Promise<void> {
    return this.writes;
  }

  refreshTokens(): RefreshTokenStore {
    return {
      load: () => this.memoryToken,
      save: (token) => {
        this.memoryToken = token;
        this.persist(token);
      },
    };
  }

  private persist(token: string | undefined): void {
    const path = this.path('session.bin');
    this.writes = this.writes
      .then(async () => {
        if (token === undefined) {
          await rm(path, { force: true });
          return;
        }
        if (!this.encryptionAvailable) return;
        await writeFile(path, await this.encryption.encryptStringAsync(token), { mode: 0o600 });
      })
      .catch(() => undefined);
  }

  private flush(): void {
    writeFileSync(this.path('settings.json'), JSON.stringify(this.settings, null, 2), {
      mode: 0o600,
    });
  }

  private path(name: string): string {
    return join(this.folder, name);
  }
}
