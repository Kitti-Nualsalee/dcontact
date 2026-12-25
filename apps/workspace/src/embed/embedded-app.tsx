/**
 * E1.14 (#488): UI of the embedded dphone — `WorkspaceApp variant="embedded"` (the same components/logic as D1.15)
 * + the click-to-call prompt where the host fills in the number (the agent must press call themselves)
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import type { CallResultMessage } from '@d-contact/dphone-embed';
import { createRoot } from 'react-dom/client';
import { SessionLocaleProvider, useTranslation } from '@d-contact/i18n/react';
import { Button, ToastRegion } from '@d-contact/ui-react';
import { createAgentWorkspaceApi, type AgentWorkspaceApi } from '../agent-api.js';
import { BrowserDphone } from '../dphone/dphone.js';
import { SipJsBrowserTransport } from '../dphone/sip-js-transport.js';
import { dialOutcomeKey } from '../dial-outcome.js';
import { appI18n } from '../i18n/index.js';
import { VOICE_DEVICES_PATH } from '../devices/device-api.js';
import { askDeviceHub, type DeviceHubTrouble } from '../external-phone-control.js';
import { WorkspaceApp, type DphoneFactory } from '../workspace-app.js';
import { createWorkSessionApi } from '../work-session.js';
import type { EmbedRuntime, PrefillState } from './embed-runtime.js';
import type { EmbeddedAuth } from './embedded-auth.js';
import { createLeaseMemory } from './lease-memory.js';
import type { HostOriginLock } from './origin-lock.js';
import '../workspace-app.css';

const createProductionDphone: DphoneFactory = (remoteAudio, callbacks) =>
  new BrowserDphone(new SipJsBrowserTransport(remoteAudio, callbacks));

export interface EmbeddedAppProps {
  auth: EmbeddedAuth;
  runtime: EmbedRuntime;
  lock: HostOriginLock;
  apiBaseUrl: string;
  tenant: string;
  createDphone?: DphoneFactory;
}

/** reasons the general "unavailable" text would get wrong */
const REASONS = ['VOICE_SCOPE_NOT_ALLOWLISTED', 'VOICE_AGENT_BUSY'] as const;

function resultMessageKey(result: CallResultMessage) {
  const reason = REASONS.find((code) => code === result.reasonCode);
  return result.status === 'unavailable' && reason
    ? (`embedCall.reason.${reason}` as const)
    : (`embedCall.result.${result.status}` as const);
}

function ClickToCallPrompt({ runtime }: { runtime: EmbedRuntime }) {
  const { t } = useTranslation('dphone');
  const [state, setState] = useState<PrefillState>(runtime.state);
  useEffect(() => runtime.subscribe(setState), [runtime]);
  const panel = useRef<HTMLElement>(null);
  const call = useRef<HTMLDivElement>(null);
  const redialled = useRef(false);
  const hadKeyboard = useRef(false);
  useEffect(() => {
    // the button the keyboard was on is gone with the answer or the call (#1359): keep it on what is said about it.
    // Not when the Agent went on to something else, here or in the CRM page around this frame
    if (
      (state.phase === 'unanswered' || state.phase === 'result') &&
      document.hasFocus() &&
      document.activeElement === document.body
    )
      panel.current?.focus();
    // the next call closed the prompt the keyboard was in: on to the phone under it
    if (state.phase === 'idle' && hadKeyboard.current && document.activeElement === document.body)
      document.querySelector<HTMLElement>('.aw-embedded')?.focus();
    hadKeyboard.current = false;
    if (state.phase === 'prefilled' && redialled.current) {
      redialled.current = false;
      call.current?.querySelector('button')?.focus();
    }
  }, [state.phase]);
  if (state.phase === 'idle') return null;
  return (
    <section
      ref={panel}
      onFocus={() => (hadKeyboard.current = true)}
      onBlur={() => (hadKeyboard.current = false)}
      tabIndex={-1}
      className="aw-panel dphone-embed-call"
      aria-label={t('embedCall.label')}
    >
      <p className="aw-step">
        {t(state.phase === 'prefilled' ? 'embedCall.fromHost' : 'embedCall.number')}
      </p>
      <p className="dphone-embed-call__number">{state.request.number}</p>
      {state.phase === 'result' ? <p role="status">{t(resultMessageKey(state.result))}</p> : null}
      {state.phase === 'dialing' ? <p role="status">{t('embedCall.checking')}</p> : null}
      {state.phase === 'unanswered' ? (
        <p role="status">{t(dialOutcomeKey(state.outcome), { number: state.request.number })}</p>
      ) : null}
      <div ref={call} className="dphone-embed-call__actions">
        {state.phase === 'prefilled' ? (
          <Button variant="primary" onPress={() => void runtime.dial()}>
            {t('embedCall.dial')}
          </Button>
        ) : null}
        {state.phase === 'unanswered' ? (
          <Button
            variant="primary"
            onPress={() => {
              redialled.current = true;
              runtime.redial();
            }}
          >
            {t('dial.again')}
          </Button>
        ) : null}
        {state.phase !== 'dialing' ? (
          <Button
            variant="ghost"
            onPress={() => {
              runtime.cancel();
              // the prompt goes away with the button: on to the phone under it
              requestAnimationFrame(() =>
                document.querySelector<HTMLElement>('.aw-embedded')?.focus(),
              );
            }}
          >
            {state.phase === 'prefilled' ? t('embedCall.cancel') : t('embedCall.close')}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

const ASK_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 30_000;

/**
 * #1340 C1: whether the tenant has Device Hub on, asked once per page after sign-in. Not guessed while the API is away:
 * a wrong guess would put the call audio in the CRM page instead of on the Agent's D-Phone. The answer is kept so the
 * phone never changes under a live call.
 */
function useDeviceHub(auth: EmbeddedAuth, apiBaseUrl: string, signedIn: boolean) {
  const [answer, setAnswer] = useState<boolean>();
  const [trouble, setTrouble] = useState<DeviceHubTrouble>();
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!signedIn || answer !== undefined) return;
    let cancelled = false;
    let timer: number | undefined;
    const ask = async (failures: number) => {
      const result = await askDeviceHub(() =>
        auth.fetch(`${apiBaseUrl.replace(/\/$/, '')}${VOICE_DEVICES_PATH}`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
        }),
      );
      if (cancelled) return;
      if (typeof result === 'boolean') {
        setTrouble(undefined);
        setAnswer(result);
        return;
      }
      if (failures >= 2) setTrouble(result);
      const delay = Math.min(FIRST_RETRY_MS * 2 ** failures, LAST_RETRY_MS);
      timer = window.setTimeout(() => void ask(failures + 1), delay * (0.75 + Math.random() / 2));
    };
    void ask(0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [auth, apiBaseUrl, signedIn, answer, round]);
  return { answer, trouble, retry: () => setRound((value) => value + 1) };
}

function DeviceHubQuestion({
  hub,
}: {
  hub: { trouble: DeviceHubTrouble | undefined; retry: () => void };
}) {
  const { t } = useTranslation('workspace');
  return (
    <section className="aw-root aw-embedded aw-phone-question">
      <div role="status">
        <h2>{t(hub.trouble ? 'phoneControl.failedTitle' : 'phoneControl.title')}</h2>
        <p>{t(hub.trouble ? `phoneControl.${hub.trouble}` : 'phoneControl.detail')}</p>
      </div>
      {hub.trouble ? (
        <Button variant="secondary" onPress={hub.retry}>
          {t('phoneControl.retry')}
        </Button>
      ) : null}
    </section>
  );
}

function EmbeddedApp({ auth, runtime, lock, apiBaseUrl, createDphone }: EmbeddedAppProps) {
  const [status, setStatus] = useState(auth.status);
  useEffect(() => auth.subscribe(setStatus), [auth]);
  const fetchWithToken = useMemo(
    () => (url: string, init: RequestInit) => auth.fetch(url, init),
    [auth],
  );
  const api = useMemo<AgentWorkspaceApi>(() => {
    const base = createAgentWorkspaceApi({
      baseUrl: apiBaseUrl,
      accessToken: () => auth.accessToken(),
      authorizedFetch: fetchWithToken,
    });
    return {
      ...base,
      // `embed.origin.revoked` for the locked origin → stop accepting/sending messages with that host immediately (E1.5 item 3)
      subscribeLive: (handlers, options) =>
        base.subscribeLive!(
          {
            ...handlers,
            onEvent: (event) => {
              const candidate = event as { type?: unknown; origin?: unknown };
              if (
                candidate?.type === 'embed.origin.revoked' &&
                typeof candidate.origin === 'string'
              ) {
                lock.revoke(candidate.origin);
              }
              handlers.onEvent(event);
            },
          },
          options,
        ),
    };
  }, [apiBaseUrl, auth, fetchWithToken, lock]);
  const leaseMemory = useMemo(
    () => createLeaseMemory(() => window.sessionStorage, lock.origin),
    [lock],
  );
  const workSession = useMemo(
    () =>
      createWorkSessionApi({
        baseUrl: apiBaseUrl,
        accessToken: () => auth.accessToken(),
        authorizedFetch: fetchWithToken,
        hostOrigin: lock.origin,
        resumeLeaseId: () => leaseMemory.resume(),
      }),
    [apiBaseUrl, auth, fetchWithToken, lock, leaseMemory],
  );
  // never logged in = the login bar (DOM) is already running; once logged in keep dphone even if a new login is needed (the call is not dropped)
  const [started, setStarted] = useState(status === 'signed-in');
  useEffect(() => {
    if (status === 'signed-in') setStarted(true);
  }, [status]);
  const deviceHub = useDeviceHub(auth, apiBaseUrl, started);
  // #1359: a dial that was just accepted: read the work now rather than at the next event
  const [dials, setDials] = useState(0);
  useEffect(
    () =>
      runtime.subscribe((state) => {
        if (state.phase === 'result' && state.result.status === 'dialing')
          setDials((count) => count + 1);
      }),
    [runtime],
  );
  if (!started) return null;
  if (deviceHub.answer === undefined) return <DeviceHubQuestion hub={deviceHub} />;
  return (
    <>
      <ClickToCallPrompt runtime={runtime} />
      <ToastRegion />
      <WorkspaceApp
        api={api}
        rereadSignal={dials}
        workSession={workSession}
        workSessionSurface="embedded"
        variant="embedded"
        phoneControlMode={deviceHub.answer ? 'device-hub' : 'browser'}
        createDphone={createDphone ?? createProductionDphone}
        onCallEvent={(event) => runtime.onCallEvent(event)}
        onLeaseChange={(leaseId) => {
          leaseMemory.changed(leaseId);
          runtime.setLease(leaseId);
        }}
      />
    </>
  );
}

export function mountEmbeddedApp(root: HTMLElement, props: EmbeddedAppProps) {
  createRoot(root).render(
    <StrictMode>
      <SessionLocaleProvider i18n={appI18n}>
        <EmbeddedApp {...props} />
      </SessionLocaleProvider>
    </StrictMode>,
  );
}
