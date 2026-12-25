import { resolvePhoneControlMode } from './external-phone-control.js';
import { E2eWorkCustomerHarness } from './e2e-work-customer-harness.js';
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createAgentWorkspaceApi, type AgentWorkspaceApi } from './agent-api.js';
import { WorkspaceAuthRoot } from './auth-root.js';
import { E2eAuthHarness } from './e2e-auth-harness.js';
import { WorkspaceApp, createDeterministicDphone, type DphoneFactory } from './workspace-app.js';
import { createSupervisorWorkspaceApi } from './supervisor-api.js';
import { SupervisorWorkspace } from './supervisor-workspace.js';
import { SessionLocaleProvider } from '@d-contact/i18n/react';
import { claimCrossAppWindow, shellUserFromClaims } from '@d-contact/ui-react';
import { appI18n } from './i18n/index.js';
import { hostOrigins, WorkspaceShell } from './shell/workspace-shell.js';
import { acceptLinksFromConsole } from './console-links.js';
import { DphonePage } from './dphone/dphone-page.js';
import { createWorkSessionApi } from './work-session.js';
import './workspace-app.css';

const root = document.getElementById('root');

if (!root) throw new Error('Workspace root element is required');

const e2eHttpApi = createAgentWorkspaceApi({
  baseUrl: window.location.origin,
  accessToken: () => 'e2e-access-token',
});
const e2eSearch = new URL(window.location.href).searchParams;
const e2eApi: AgentWorkspaceApi = {
  // E1.12: routing WS only for specs that mock the WS themselves (`?live=1`) — other specs have no WS, as before
  ...(e2eSearch.get('live') === '1'
    ? { subscribeLive: (handlers, options) => e2eHttpApi.subscribeLive!(handlers, options) }
    : {}),
  snapshot: () => e2eHttpApi.snapshot(),
  becomeAvailable: (workSessionLeaseId) => e2eHttpApi.becomeAvailable(workSessionLeaseId),
  // #938 status picker page — specs that do not send agentStatusV1 in the snapshot do not use this part
  setAgentState: (workSessionLeaseId, state) =>
    e2eHttpApi.setAgentState!(workSessionLeaseId, state),
  notReadyReasons: () => e2eHttpApi.notReadyReasons!(),
  setAfterWork: (afterWork) => e2eHttpApi.setAfterWork!(afterWork),
  submitWrapup: (input) => e2eHttpApi.submitWrapup(input),
  submitWrapupV1: (input) => e2eHttpApi.submitWrapupV1!(input),
  // AM3 outcome choices — specs that do not mock the route fall back to the two fixed outcomes
  dispositionChoices: (interactionId) => e2eHttpApi.dispositionChoices!(interactionId),
  setRecordingPaused: (interactionId, paused) =>
    e2eHttpApi.setRecordingPaused!(interactionId, paused),
  // #1267 call transfer — only specs whose snapshot answers `callTransferV1` use it
  transfers: e2eHttpApi.transfers,
  wrapupResult: (interactionId) => e2eHttpApi.wrapupResult!(interactionId),
  dialOutcome: (interactionId) => e2eHttpApi.dialOutcome!(interactionId),
  wrapupCommand: (interactionId, commandId) => e2eHttpApi.wrapupCommand!(interactionId, commandId),
  // #1044 web chat — only specs whose snapshot answers `webchatV1` use it
  webchat: e2eHttpApi.webchat,
  // #1061 agent callbacks — only specs whose snapshot answers `agentCallbacksV1` use it
  callbacks: e2eHttpApi.callbacks,
  // #1073 my shifts — only specs whose snapshot answers `wfmMyShiftsV1` use it
  shifts: e2eHttpApi.shifts,
  // #1086 preview dialing — only specs whose snapshot answers `outboundPreviewV1` use it
  preview: e2eHttpApi.preview,
  // #1158 U3 D-Phone devices for the device-hub start page — specs that do not mock the route do not reach it
  voiceDevices: e2eHttpApi.voiceDevices,
  sipCredentials: async (workSessionLeaseId) => ({
    leaseId: workSessionLeaseId,
    extension: '1000',
    authorizationUsername: '1000',
    authorizationPassword: 'e2e-only',
    sipDomain: 'e2e.invalid',
    wssUrl: 'wss://e2e.invalid',
    telephonyNodeId: 'fs-e2e',
    iceServers: [],
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  }),
};
const e2eSupervisorApi = createSupervisorWorkspaceApi({
  baseUrl: window.location.origin,
  accessToken: () => 'e2e-access-token',
});
const e2eView = e2eSearch.get('view');
// E1.12: work-session lease through the origin's real API — a spec that does not mock it gets 404 = flag off (old behavior)
const e2eWorkSession = createWorkSessionApi({
  baseUrl: window.location.origin,
  accessToken: () => 'e2e-access-token',
});

const e2eTenantAlias = e2eSearch.get('tenant') ?? undefined;
// #588: simulated user of the user menu — sign-outs are counted in `window.__signOuts` for specs to check
const e2eSignOut = async () => {
  const w = window as unknown as { __signOuts?: number };
  w.__signOuts = (w.__signOuts ?? 0) + 1;
};
const e2eShellProps = {
  apiBaseUrl: window.location.origin,
  accessToken: () => 'e2e-access-token',
  tenantAlias: e2eTenantAlias,
  account: {
    user: shellUserFromClaims(
      {
        name: 'Workspace Tester',
        email: 'workspace-e2e@demo.example',
        realm_access: { roles: ['agent'] },
      },
      e2eTenantAlias,
    ),
    onSignOut: e2eSignOut,
  },
} as const;

// must be a constant — WorkspaceApp creates a new dphone when the factory changes (a re-render must not cut the call)
const e2eCreateDphone: DphoneFactory = (remoteAudio, callbacks) => {
  remoteAudio.addEventListener('e2e:sip-terminated', () => callbacks.onSessionTerminated?.());
  remoteAudio.addEventListener('e2e:control-disconnected', () =>
    callbacks.onControlDisconnected?.(),
  );
  return createDeterministicDphone(callbacks);
};

/** #588: in-hand work state is passed from WorkspaceApp up to the shell the same way as auth-root */
function E2eAgentWorkspace() {
  const [workInHand, setWorkInHand] = useState(false);
  return (
    <WorkspaceShell {...e2eShellProps} appId="agent-workspace" workInHand={workInHand}>
      <WorkspaceApp
        phoneControlMode={resolvePhoneControlMode(
          e2eSearch.get('phoneControl') ?? import.meta.env.VITE_SOFTPHONE_CONTROL,
        )}
        api={e2eApi}
        tenantLabel="demo"
        createDphone={e2eCreateDphone}
        workSession={e2eWorkSession}
        onSignOut={() => void e2eSignOut()}
        onWorkInHandChange={setWorkInHand}
      />
    </WorkspaceShell>
  );
}

// D1.15 (#454): `/dphone` is the dphone window detached from Workspace — it has no session/token of its own
// it talks to the working tab over BroadcastChannel, so it needs no AuthProvider
const application =
  window.location.pathname === '/dphone' ? (
    <SessionLocaleProvider i18n={appI18n}>
      <DphonePage />
    </SessionLocaleProvider>
  ) : import.meta.env.MODE === 'e2e' ? (
    <SessionLocaleProvider i18n={appI18n}>
      {e2eView === 'customer-trial' ? (
        <E2eWorkCustomerHarness />
      ) : e2eSearch.get('authHarness') === '1' ? (
        <E2eAuthHarness />
      ) : e2eView === 'supervisor' ? (
        <WorkspaceShell {...e2eShellProps} appId="supervisor-workspace">
          <SupervisorWorkspace api={e2eSupervisorApi} tenantLabel="demo" />
        </WorkspaceShell>
      ) : (
        <E2eAgentWorkspace />
      )}
    </SessionLocaleProvider>
  ) : (
    <WorkspaceAuthRoot />
  );

// #1158 (ADR-041): Console links find this window by name instead of opening a second Workspace
if (window.location.pathname !== '/dphone') {
  claimCrossAppWindow('workspace');
  acceptLinksFromConsole(hostOrigins().console);
}

createRoot(root).render(<StrictMode>{application}</StrictMode>);
