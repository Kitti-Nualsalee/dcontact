/**
 * D-Phone desktop main process (ADR-039 item 1, #1106).
 *
 * Owns what needs the OS: sign-in in the system browser, the keychain, the tray icon, notifications, global
 * shortcuts and open-at-login. The device itself (Hub socket, SIP, audio) runs in the renderer, which stays alive
 * while its window is hidden, so closing the window never drops the line.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  session,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import i18next, { type TFunction } from 'i18next';
import {
  IPC,
  type AppSettings,
  type BootInfo,
  type ApiRequest,
  type ApiResponse,
  type CallAction,
  type CrmOpenResult,
  type LoginResult,
  type TrayState,
} from '../shared/bridge';
import { DEFAULT_LOCALE, NAMESPACE, resources } from '../shared/i18n';
import { hubUrl, resolveConfig, type DesktopConfig } from './config';
import { forwardApi, readCallWork, serverHasAgent } from './agent';
import { CrmOpenedCalls, openCrmPage } from './crm-pop';
import { OidcError, OidcSession, type SessionUser } from './oidc';
import { LocalStorage } from './storage';
import { callbackPage } from './callback-page';

declare const __APP_VERSION__: string;

const HOTKEYS = { accept: 'CommandOrControl+Alt+A', hangup: 'CommandOrControl+Alt+H' } as const;
const MICROPHONE_SETTINGS: Record<string, string> = {
  darwin: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  win32: 'ms-settings:privacy-microphone',
};

/** `--dc-surface-page` of each theme (renderer/theme/theme.css) */
const WINDOW_BACKGROUND = { dark: '#0a0f1a', light: '#f4f7fb' } as const;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void start();
}

async function start(): Promise<void> {
  // Windows ties notifications to this id; it must match the installer's appId
  if (process.platform === 'win32') app.setAppUserModelId('app.dcontact.dphone');
  // WebRTC audio must keep running while the window is hidden in the tray
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  // dev-only test hooks (#1106): a fake microphone for unattended runs; never in an installed app
  if (!app.isPackaged && process.env.DPHONE_DEV_FAKE_MEDIA === '1') {
    app.commandLine.appendSwitch('use-fake-device-for-media-stream');
    app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  }

  await app.whenReady();

  const storage = new LocalStorage(app.getPath('userData'), safeStorage, {
    locale: DEFAULT_LOCALE,
    openAtLogin: app.isPackaged,
    theme: 'dark',
    audioInput: '',
    audioOutput: '',
  });
  const i18n = i18next.createInstance();
  await i18n.init({
    resources,
    lng: storage.appSettings().locale,
    fallbackLng: DEFAULT_LOCALE,
    ns: [NAMESPACE],
    defaultNS: NAMESPACE,
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  const t: TFunction = i18n.t.bind(i18n);

  const configResult = resolveConfig(process.env, storage.readConfigFile(), app.isPackaged);
  const config: DesktopConfig | undefined = configResult.ok ? configResult.config : undefined;
  const apiOrigin = config ? new URL(config.apiUrl).origin : '';

  let window: BrowserWindow | undefined;
  let tray: Tray | undefined;
  let quitting = false;
  let readyToQuit = false;
  let state: TrayState = {
    signedIn: false,
    online: false,
    attached: false,
    sip: 'UNREGISTERED',
    microphone: 'UNKNOWN',
    call: 'IDLE',
  };
  let ringing: Notification | undefined;

  const send = (channel: string, value: unknown) => {
    if (window && !window.isDestroyed()) window.webContents.send(channel, value);
  };

  // #1112: the token's roles say agent, but the server may have no Agent for the user (a Phone line only)
  let serverAgent: { username: string; agent: boolean } | undefined;
  const sessionUser = (): SessionUser | null => {
    const user = oidc?.user();
    if (!user) return null;
    return {
      ...user,
      ...(serverAgent?.username === user.username && !serverAgent.agent ? { agent: false } : {}),
      ...(oidc?.signInEnded() ? { signInEnded: true } : {}),
    };
  };
  const checkAgent = async () => {
    const user = oidc?.user();
    if (!config || !oidc || !user?.agent) return;
    const accessToken = await oidc.accessToken().catch(() => undefined);
    if (!accessToken) return;
    const agent = await serverHasAgent(config.apiUrl, accessToken);
    if (agent === undefined || oidc.user()?.username !== user.username) return;
    serverAgent = { username: user.username, agent };
    send(IPC.session, sessionUser());
  };

  const oidc: OidcSession | undefined = config
    ? new OidcSession({
        issuer: config.oidcIssuer,
        clientId: config.oidcClientId,
        // a silent identity provider must not hold the app without a window
        fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }),
        openExternal: async (url, options) => {
          // dev-only: print the sign-in URL so a test browser can open it instead of the system browser
          if (!app.isPackaged && process.env.DPHONE_DEV_PRINT_LOGIN_URL === '1') {
            console.log(`DPHONE_LOGIN_URL ${url}`);
            return;
          }
          await shell.openExternal(url, { activate: options?.background !== true });
        },
        busy: () => state.call !== 'IDLE',
        store: storage.refreshTokens(),
        callbackPage: (result) => callbackPage(t, storage.appSettings().locale, result),
        onSession: (user) => {
          send(IPC.session, user ? sessionUser() : null);
          refreshTray();
          if (user) void checkAgent();
        },
        onLostDuringCall: () => send(IPC.session, sessionUser()),
        onAccessToken: (accessToken) => send(IPC.token, accessToken),
      })
    : undefined;
  await storage.loadSession();
  if (oidc) await oidc.restore().catch(() => false);
  void checkAgent();

  const applyLoginItem = (settings: AppSettings) => {
    // only an installed app registers itself; a dev run must not add Electron to the login items
    if (!app.isPackaged) return;
    app.setLoginItemSettings({ openAtLogin: settings.openAtLogin, args: ['--hidden'] });
  };
  applyLoginItem(storage.appSettings());

  // --- the renderer is the only page and it is local; deny everything else ---

  // pathToFileURL encodes spaces, '#' and non-ASCII user folders the way the page URL reports them
  const rendererUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href;
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    event.senderFrame?.url.split('#')[0] === rendererUrl;

  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const fromApp = contents.getURL().split('#')[0] === rendererUrl;
    const audioOnly =
      permission === 'media' &&
      (details as { mediaTypes?: string[] }).mediaTypes?.every((type) => type === 'audio') !==
        false;
    callback(fromApp && audioOnly);
  });
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission) =>
      contents?.getURL().split('#')[0] === rendererUrl &&
      (permission === 'media' || permission === 'speaker-selection'),
  );
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  const showWindow = () => {
    if (!window || window.isDestroyed()) createWindow();
    window?.show();
    window?.focus();
  };

  const createWindow = () => {
    window = new BrowserWindow({
      width: 360,
      height: 660,
      minWidth: 320,
      minHeight: 620,
      // the page background, so the window does not flash white before the page paints
      backgroundColor: WINDOW_BACKGROUND[storage.appSettings().theme],
      show: false,
      title: t('app.title'),
      icon: join(__dirname, '../assets/icon.png'),
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    // one interface for media: agents on a VPN or with several networks would otherwise offer candidates that
    // make FreeSWITCH switch the media target mid-handshake, and DTLS never completes (#1106 dev trial)
    window.webContents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');
    window.on('close', (event) => {
      // closing keeps the app (and the line) running in the tray
      if (!quitting) {
        event.preventDefault();
        window?.hide();
      }
    });
    window.once('ready-to-show', () => {
      // started at login: stay in the tray (Windows passes --hidden, macOS reports it)
      const atLogin =
        process.argv.includes('--hidden') ||
        (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
      if (!atLogin) window?.show();
    });
    window.webContents.on('render-process-gone', () => {
      // the call went with the page, and nothing is left to report its end
      state = { ...state, online: false, sip: 'UNREGISTERED', call: 'IDLE' };
      refreshTray();
      oidc?.callEnded();
    });
    void window.loadURL(rendererUrl);
  };

  // --- tray, notifications and shortcuts follow the device state the renderer reports ---

  const trayStateKey = () => {
    if (!state.signedIn) return 'signedOut';
    if (state.call === 'RINGING') return state.outgoing ? 'outgoingRinging' : 'ringing';
    if (state.call === 'ACTIVE') return state.outgoing ? 'outgoing' : 'active';
    if (!state.online) return 'offline';
    // #1112: on the Phone line (not selected for customer work) Phone calls still ring here
    return state.sip === 'REGISTERED' && state.microphone === 'READY'
      ? state.attached
        ? 'ready'
        : 'phoneLine'
      : 'notReady';
  };

  const callAction = (action: CallAction) => send(IPC.callAction, action);

  function refreshTray() {
    if (!tray) return;
    tray.setToolTip(t('tray.tooltip', { state: t(`tray.state.${trayStateKey()}`) }));
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t(`tray.state.${trayStateKey()}`), enabled: false },
        { type: 'separator' },
        { label: t('tray.show'), click: showWindow },
        {
          label: t('tray.accept'),
          enabled: state.call === 'RINGING',
          click: () => callAction('accept'),
        },
        {
          label: t('tray.hangup'),
          enabled: state.call === 'ACTIVE',
          click: () => callAction('hangup'),
        },
        { type: 'separator' },
        { label: t('tray.quit'), click: () => void quit() },
      ]),
    );
  }

  const trayImage = () => {
    const image = nativeImage.createFromPath(join(__dirname, '../assets/tray.png'));
    return image.resize({ width: process.platform === 'darwin' ? 18 : 16 });
  };
  // a packaged app carries its own icon; a run from the repository would show Electron's
  if (!app.isPackaged) app.dock?.setIcon(join(__dirname, '../assets/icon.png'));
  tray = new Tray(trayImage());
  tray.on('click', showWindow);
  refreshTray();

  const notifyRinging = () => {
    if (!Notification.isSupported()) return;
    ringing?.close();
    const phoneOnly = sessionUser()?.agent === false;
    ringing = new Notification({
      title: t(
        state.outgoing
          ? 'notification.outgoingTitle'
          : phoneOnly
            ? 'notification.ringingTitlePhone'
            : 'notification.ringingTitle',
      ),
      body: t(phoneOnly ? 'notification.ringingBodyPhone' : 'notification.ringingBody'),
      urgency: 'critical',
      timeoutType: 'never',
      // macOS shows the action on the banner; Windows opens the app on click
      actions:
        process.platform === 'darwin' ? [{ type: 'button', text: t('notification.accept') }] : [],
    });
    ringing.on('click', showWindow);
    ringing.on('action', () => callAction('accept'));
    ringing.show();
  };

  const onStateChange = (next: TrayState, previous: TrayState) => {
    if (next.call === 'RINGING' && previous.call !== 'RINGING') {
      notifyRinging();
      // bring the phone up without taking the keyboard from what the Agent is typing
      if (!window?.isVisible()) window?.showInactive();
      window?.flashFrame(true);
      if (process.platform === 'darwin') app.dock?.bounce('critical');
    }
    if (next.call !== 'RINGING' && previous.call === 'RINGING') {
      ringing?.close();
      ringing = undefined;
      window?.flashFrame(false);
    }
  };

  globalShortcut.register(HOTKEYS.accept, () => {
    if (state.call === 'RINGING') callAction('accept');
  });
  globalShortcut.register(HOTKEYS.hangup, () => {
    if (state.call === 'ACTIVE') callAction('hangup');
  });

  const quit = () => app.quit();

  /** every quit path (tray, Cmd+Q, log-off) confirms during a call, then releases the device */
  let preparingQuit = false;
  const prepareQuit = async () => {
    if (preparingQuit) return;
    preparingQuit = true;
    if (state.call === 'ACTIVE') {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        title: t('quit.busyTitle'),
        message: t('quit.busyTitle'),
        detail: t('quit.busyBody'),
        buttons: [t('quit.cancel'), t('quit.confirm')],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) {
        preparingQuit = false;
        return;
      }
    }
    quitting = true;
    await stopDevice();
    // let a rotated refresh token reach the disk, or the next start would present a used one
    await storage.flushed();
    readyToQuit = true;
    app.quit();
  };

  /** asks the page to unregister SIP and close the Hub socket; gives up after two seconds */
  const stopDevice = () =>
    new Promise<void>((resolve) => {
      if (!window || window.isDestroyed()) return resolve();
      const timer = setTimeout(done, 2_000);
      function done() {
        clearTimeout(timer);
        ipcMain.removeListener(IPC.shutdownDone, done);
        resolve();
      }
      ipcMain.once(IPC.shutdownDone, done);
      send(IPC.shutdown, null);
    });

  // --- IPC: every handler checks that the sender is the app's own page ---

  const handle = <T>(channel: string, fn: (...args: unknown[]) => T | Promise<T>) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!trusted(event)) throw new Error('untrusted sender');
      return fn(...args);
    });

  handle(IPC.boot, (): BootInfo => {
    const platform = process.platform;
    const platformName =
      platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : 'Linux';
    return {
      config: config
        ? {
            ok: true,
            hubUrl: hubUrl(config.apiUrl),
            apiUrl: config.apiUrl,
            apiHost: new URL(config.apiUrl).host,
          }
        : { ok: false, reason: configResult.ok ? 'MISSING' : configResult.reason },
      user: sessionUser(),
      // the host name may carry a person's name; the label names the platform only
      deviceLabel: `D-Phone ${platformName}`,
      appVersion: __APP_VERSION__,
      platform,
      settings: storage.appSettings(),
      hotkeys: {
        accept: shortcutLabel(HOTKEYS.accept, platform),
        hangup: shortcutLabel(HOTKEYS.hangup, platform),
      },
    };
  });
  handle(
    IPC.accessToken,
    async (force) => (await oidc?.accessToken({ force: force === true })) ?? null,
  );
  handle(IPC.login, async (): Promise<LoginResult> => {
    if (!oidc) return { ok: false, code: 'NOT_CONFIGURED' };
    try {
      await oidc.login();
      showWindow();
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error instanceof OidcError ? error.code : 'UNKNOWN' };
    }
  });
  handle(IPC.cancelLogin, () => oidc?.cancelLogin());
  handle(IPC.logout, async () => {
    await oidc?.logout();
  });
  // a device id belongs to one user on one server: another agent on a shared computer registers their own
  const deviceKey = () => {
    const user = oidc?.user();
    return config && user ? `${apiOrigin}|${user.username}` : undefined;
  };
  handle(IPC.deviceId, () => {
    const key = deviceKey();
    return key ? (storage.deviceId(key) ?? null) : null;
  });
  handle(IPC.setDeviceId, (deviceId) => {
    const key = deviceKey();
    if (!key) return;
    // null forgets a revoked or unknown device so the next connection registers a new one
    if (deviceId === null) storage.forgetDevice(key);
    else if (typeof deviceId === 'string') storage.setDeviceId(key, deviceId);
  });
  handle(IPC.callWork, async () => {
    if (!config || !oidc || !sessionUser()?.agent) return null;
    const accessToken = await oidc.accessToken().catch(() => undefined);
    return accessToken ? readCallWork(config.apiUrl, accessToken) : null;
  });
  handle(IPC.api, async (request): Promise<ApiResponse | null> => {
    if (!config || !oidc || !sessionUser()?.agent) return null;
    const accessToken = await oidc.accessToken().catch(() => undefined);
    return accessToken ? forwardApi(config.apiUrl, accessToken, request as ApiRequest) : null;
  });
  const crmOpened = new CrmOpenedCalls();
  handle(IPC.crmOpen, async (interactionId, moment): Promise<CrmOpenResult> => {
    if (!config || !oidc || !sessionUser()?.agent) return 'OFF';
    const accessToken = await oidc.accessToken().catch(() => undefined);
    if (!accessToken) return 'FAILED';
    return openCrmPage(
      {
        apiUrl: config.apiUrl,
        accessToken,
        opened: crmOpened,
        openExternal: (url) => shell.openExternal(url),
      },
      { interactionId, moment },
    );
  });
  handle(IPC.ownLease, () => {
    const key = deviceKey();
    return key ? (storage.ownLease(key) ?? null) : null;
  });
  handle(IPC.setOwnLease, (leaseId) => {
    const key = deviceKey();
    if (key && (leaseId === null || typeof leaseId === 'string')) storage.setOwnLease(key, leaseId);
  });
  handle(IPC.updateSettings, async (patch) => {
    const next = storage.updateSettings((patch ?? {}) as Partial<AppSettings>);
    await i18n.changeLanguage(next.locale);
    applyLoginItem(next);
    refreshTray();
    window?.setBackgroundColor(WINDOW_BACKGROUND[next.theme]);
    send(IPC.settings, next);
    return next;
  });
  handle(IPC.openMicrophoneSettings, async () => {
    const target = MICROPHONE_SETTINGS[process.platform];
    if (target) await shell.openExternal(target);
  });
  ipcMain.on(IPC.reportState, (event, next: TrayState) => {
    if (!trusted(event) || typeof next !== 'object' || next === null) return;
    const previous = state;
    state = next;
    onStateChange(next, previous);
    // signing out also reports no call: there is no session to bring back then
    if (next.signedIn && previous.call !== 'IDLE' && next.call === 'IDLE') oidc?.callEnded();
    refreshTray();
  });

  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('before-quit', (event) => {
    if (readyToQuit) return;
    event.preventDefault();
    void prepareQuit();
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  // the app lives in the tray: closing the last window must not quit it
  app.on('window-all-closed', () => undefined);

  createWindow();
}

function shortcutLabel(accelerator: string, platform: string): string {
  if (platform === 'darwin') {
    return accelerator.replace('CommandOrControl', '⌘').replace('Alt', '⌥').replaceAll('+', '');
  }
  return accelerator.replace('CommandOrControl', 'Ctrl');
}
