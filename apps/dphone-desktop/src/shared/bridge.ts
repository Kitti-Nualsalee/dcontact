/**
 * The contract between the main process and the renderer (exposed by the preload as `window.dphone`).
 * The refresh token never crosses it; the renderer only gets short-lived access tokens for the Hub handshake.
 */
import type {
  DeviceCallState,
  DeviceMicrophoneState,
  DeviceSipState,
} from '@d-contact/device-protocol/protocol';
import type { CallWork } from '@d-contact/device-protocol/call-work';
import type { Locale } from './i18n';

export interface SessionUser {
  name: string;
  username: string;
  /** holds the agent realm role (display only): a Phone-line-only user has no customer work */
  agent: boolean;
  /** the sign-in ended during a call; the app deals with it once the call is over */
  signInEnded?: boolean;
}

export type Theme = 'dark' | 'light';

export interface AppSettings {
  locale: Locale;
  openAtLogin: boolean;
  theme: Theme;
  /** Chromium device ids; empty means the system default */
  audioInput: string;
  audioOutput: string;
}

export type BootConfig =
  | { ok: true; hubUrl: string; apiUrl: string; apiHost: string }
  | { ok: false; reason: 'MISSING' | 'INVALID' };

export interface BootInfo {
  config: BootConfig;
  user: SessionUser | null;
  deviceLabel: string;
  appVersion: string;
  platform: string;
  settings: AppSettings;
  hotkeys: { accept: string; hangup: string };
}

export type LoginResult = { ok: true } | { ok: false; code: string };

/** what the tray, notifications and hotkeys need to know about the device */
export interface TrayState {
  signedIn: boolean;
  online: boolean;
  attached: boolean;
  sip: DeviceSipState;
  microphone: DeviceMicrophoneState;
  call: DeviceCallState;
  /** #1359: the call is one the Agent dialled */
  outgoing?: boolean;
}

/** a request to the D-Contact API that the main process sends with the Agent's token (#1340) */
export interface ApiRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

/** status 0 = the server could not be reached */
export interface ApiResponse {
  status: number;
  body: string;
}

export type CallAction = 'accept' | 'decline' | 'hangup';

/** #1340 (B1): the moment of a call at which the CRM page may open */
export type CrmMoment = 'RINGING' | 'ANSWERED';

/**
 * What came of asking for the CRM page of a call. Only `NO_IDENTIFIER` and `FAILED` are told to the Agent; the rest
 * are normal (nothing set up, another moment, the CRM is embedded, already opened).
 */
export type CrmOpenResult =
  'OPENED' | 'ALREADY_OPENED' | 'OFF' | 'LATER' | 'EMBEDDED' | 'NO_IDENTIFIER' | 'FAILED';

export interface DphoneBridge {
  boot(): Promise<BootInfo>;
  accessToken(force: boolean): Promise<string | null>;
  login(): Promise<LoginResult>;
  cancelLogin(): Promise<void>;
  logout(): Promise<void>;
  /** the Hub-assigned id of this device for the signed-in user on this server */
  deviceId(): Promise<string | null>;
  setDeviceId(deviceId: string | null): Promise<void>;
  /** the customer work of the incoming call; null when the server has none (yet) */
  callWork(): Promise<CallWork | null>;
  /** the work session lease and Agent calls (#1340); null when signed out */
  api(request: ApiRequest): Promise<ApiResponse | null>;
  /** #1340 (B1): asks the server for the CRM page of this call and opens it in the system browser */
  crmOpen(interactionId: string, moment: CrmMoment): Promise<CrmOpenResult>;
  /** the work session lease this app held, so a restart does not call it "another D-Phone" */
  ownLease(): Promise<string | null>;
  setOwnLease(leaseId: string | null): Promise<void>;
  reportState(state: TrayState): void;
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  openMicrophoneSettings(): Promise<void>;
  onSession(listener: (user: SessionUser | null) => void): () => void;
  onAccessToken(listener: (accessToken: string) => void): () => void;
  onCallAction(listener: (action: CallAction) => void): () => void;
  onSettings(listener: (settings: AppSettings) => void): () => void;
  onShutdown(listener: () => void): () => void;
  shutdownDone(): void;
}

export const IPC = {
  boot: 'dphone:boot',
  accessToken: 'dphone:access-token',
  login: 'dphone:login',
  cancelLogin: 'dphone:cancel-login',
  logout: 'dphone:logout',
  deviceId: 'dphone:device-id',
  setDeviceId: 'dphone:set-device-id',
  callWork: 'dphone:call-work',
  api: 'dphone:api',
  crmOpen: 'dphone:crm-open',
  ownLease: 'dphone:own-lease',
  setOwnLease: 'dphone:set-own-lease',
  reportState: 'dphone:report-state',
  updateSettings: 'dphone:update-settings',
  openMicrophoneSettings: 'dphone:open-microphone-settings',
  session: 'dphone:session',
  token: 'dphone:token',
  callAction: 'dphone:call-action',
  settings: 'dphone:settings',
  shutdown: 'dphone:shutdown',
  shutdownDone: 'dphone:shutdown-done',
} as const;
