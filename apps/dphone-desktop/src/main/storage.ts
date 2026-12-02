/**
 * Local state of D-Phone desktop in the app's user data folder (#1106).
 *
 * - `settings.json`: language, open-at-login and the deviceId the Hub assigned, per API origin
 * - `session.bin`: the refresh token encrypted with the OS keychain (`safeStorage`: Keychain on macOS, DPAPI on
 *   Windows). When the OS offers no encryption the token stays in memory only and the user signs in each start.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppSettings } from '../shared/bridge';
import { DEFAULT_LOCALE, isLocale } from '../shared/i18n';
import type { RefreshTokenStore } from './oidc';

export interface Encryption {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

interface StoredSettings extends AppSettings {
  devices: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    this.settings = {
      locale: isLocale(value.locale) ? value.locale : (defaults.locale ?? DEFAULT_LOCALE),
      openAtLogin:
        typeof value.openAtLogin === 'boolean' ? value.openAtLogin : defaults.openAtLogin,
      devices,
    };
  }

  /** `config.json` written by the administrator or installer; never written by the app */
  readConfigFile(): unknown {
    return readJson(this.path('config.json'));
  }

  appSettings(): AppSettings {
    return { locale: this.settings.locale, openAtLogin: this.settings.openAtLogin };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    if (patch.locale !== undefined && isLocale(patch.locale)) this.settings.locale = patch.locale;
    if (typeof patch.openAtLogin === 'boolean') this.settings.openAtLogin = patch.openAtLogin;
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

  refreshTokens(): RefreshTokenStore {
    return {
      load: () => {
        if (this.memoryToken !== undefined) return this.memoryToken;
        if (!this.encryption.isEncryptionAvailable()) return undefined;
        try {
          this.memoryToken = this.encryption.decryptString(readFileSync(this.path('session.bin')));
        } catch {
          this.memoryToken = undefined;
        }
        return this.memoryToken;
      },
      save: (token) => {
        this.memoryToken = token;
        if (token === undefined) {
          rmSync(this.path('session.bin'), { force: true });
          return;
        }
        if (!this.encryption.isEncryptionAvailable()) return;
        writeFileSync(this.path('session.bin'), this.encryption.encryptString(token), {
          mode: 0o600,
        });
      },
    };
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
