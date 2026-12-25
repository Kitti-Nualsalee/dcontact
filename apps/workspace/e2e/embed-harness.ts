import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from './fixtures';
import type { Frame, Page } from '@playwright/test';
import { th } from './catalog';

/**
 * E1.14/E1.15: e2e harness of the embedded dphone — a host on another origin + the `/dphone/embed` shell + simulated Keycloak/API/WS
 * E1.14 (#488): the dphone embedded in a host page on another origin (real Chromium, real iframe)
 *
 * API/Keycloak/WS are simulated with routes (the real ones are checked in API integration and the Keycloak boundary) — the evidence here is on
 * the browser side: origin lock, popup login, lease `embedded`, the D1.15 dphone component in the iframe,
 * screen-pop/activity/click-to-call through postMessage v1, and the token never leaving the iframe
 */

const releases = fileURLToPath(
  new URL('../../../packages/dphone-embed/releases/', import.meta.url),
);

/** the launcher file of `v1` (alias) or `v1.0.0` from `packages/dphone-embed/releases` */
export function launcherRelease(requested: string): string {
  const index = JSON.parse(readFileSync(`${releases}index.json`, 'utf8')) as {
    aliases: Record<string, string>;
  };
  const version = /^v\d+$/.test(requested) ? index.aliases[requested] : requested.replace(/^v/, '');
  return readFileSync(`${releases}${version}/dphone-launcher.js`, 'utf8');
}

export const HOST = 'https://crm.example.test';
export const DPHONE = 'http://127.0.0.1:4173';
export const ISSUER = 'https://id.example.test/realms/dcontact';
export const ACCESS_TOKEN = `e2e-access-${randomUUID()}`;
export const REFRESH_TOKEN = `e2e-refresh-${randomUUID()}`;

const hostPage = (origin: string) => `<!doctype html>
<html lang="th"><head><meta charset="utf-8"><title>CRM</title></head>
<body>
<h1>CRM test</h1>
<label>Note <textarea id="crm-note"></textarea></label>
<iframe id="dphone" title="dphone" src="${DPHONE}/dphone/embed?tenant=demo"
  allow="microphone; autoplay" style="width:380px;height:720px;border:0"></iframe>
<script>
  window.__messages = [];
  window.addEventListener('message', (event) => {
    if (event.origin !== '${DPHONE}') return;
    window.__messages.push(event.data);
    if (event.data && event.data.type === 'dphone.activity') {
      document.getElementById('dphone').contentWindow.postMessage(
        { v: 1, type: 'dphone.activity.ack', interactionId: event.data.interactionId }, '${DPHONE}');
    }
  });
  window.__send = (message) =>
    document.getElementById('dphone').contentWindow.postMessage(message, '${DPHONE}');
</script>
<p data-origin="${origin}"></p>
</body></html>`;

const shell = (screenPopLevel: string, ownerWindow = false) => `<!doctype html>
<html lang="th"><head><meta charset="utf-8"><title>dphone</title>
<script type="application/json" id="dphone-embed-config">${JSON.stringify({
  v: 1,
  ownerWindow,
  tenant: 'demo',
  allowedHostOrigins: [HOST],
  auth: { issuer: ISSUER, clientId: 'dphone-embedded' },
  screenPopLevels: { [HOST]: screenPopLevel },
})}</script>
<script type="module" src="/src/embed/main.ts"></script>
</head><body><div id="dphone-embed-root"></div></body></html>`;

// the same callback page as the API's `/dphone/auth/callback` (sends code/state to the opener on the same origin)
const callbackPage = `<!doctype html><html><head><script>
  const params = new URLSearchParams(location.search);
  window.opener.postMessage({ type: 'dphone.auth.callback', code: params.get('code'),
    state: params.get('state'), error: null }, location.origin);
  window.close();
</script></head><body></body></html>`;

const interaction = (state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP') => ({
  id: 'interaction-embed-1',
  state,
  version: state === 'ASSIGNED' ? '1' : state === 'ACTIVE' ? '2' : '3',
  caller: '081-234-5678',
  queue: { id: 'queue-service', name: 'Customer Service' },
  offerExpiresAt: '2099-01-01T00:00:20.000Z',
  answeredAt: state === 'ASSIGNED' ? null : '2026-09-28T10:00:00.000Z',
  endedAt: state === 'WRAPUP' ? '2026-09-28T10:02:00.000Z' : null,
});

export interface HubDevice {
  deviceId: string;
  kind: 'desktop' | 'mobile' | 'chrome-extension' | 'simulator';
  label: string;
  online: boolean;
}

export async function setup(
  page: Page,
  options: {
    ownerWindow?: boolean;
    screenPopLevel?: string;
    hostOrigin?: string;
    /** another host page (e.g. the E1.15 reference host) — must contain the dphone iframe */
    hostHtml?: (origin: string) => string;
    path?: string;
    /** #1340 C1: the tenant has Device Hub on — the embed uses the Agent's D-Phone devices below */
    deviceHub?: { devices: HubDevice[]; attachedDeviceId?: string };
  } = {},
) {
  const origin = options.hostOrigin ?? HOST;
  const server = {
    ownerAllowed: true,
    ownerPolicyChecks: 0,
    lease: undefined as string | undefined,
    leaseBodies: [] as Record<string, unknown>[],
    screenPops: [] as { headers: Record<string, string>; body: unknown }[],
    clickToCalls: [] as { headers: Record<string, string>; body: unknown }[],
    wrapups: 0,
    agentState: 'RESERVED' as string,
    hubDevices: (options.deviceHub?.devices ?? []) as HubDevice[],
    attachedDeviceId: (options.deviceHub?.attachedDeviceId ?? null) as string | null,
    hubCommands: [] as { headers: Record<string, string>; body: { action: string } }[],
    hubAttaches: [] as { deviceId: string }[],
    state: 'ASSIGNED' as 'ASSIGNED' | 'ACTIVE' | 'WRAPUP' | 'NONE',
    /** #1359 the work is a call the Agent dialled from the CRM, to this number */
    dialled: undefined as string | undefined,
    /** what the attached D-Phone says about its own call */
    deviceCall: 'IDLE' as 'IDLE' | 'RINGING' | 'ACTIVE',
    /** the reason click-to-call answers `unavailable` with; unset = blocked by Governance */
    dialUnavailable: undefined as string | undefined,
    /** #1359 click-to-call is accepted: the work becomes an outgoing call to the number */
    dialAccepted: false,
    /** another id than the default one = the next call */
    interactionId: undefined as string | undefined,
    /** #1359 why the dialled call never connected; undefined = the server does not know the call */
    dialOutcome: undefined as string | undefined,
    dialOutcomeDelayMs: 0,
    authorization: new Set<string>(),
    sendWorkspaceEvent: undefined as ((event: unknown) => void) | undefined,
    /** #1340 a lease of this Agent that lapsed while its work kept it (a place that stopped heartbeating) */
    lapsedHolder: undefined as Record<string, unknown> | undefined,
    takeovers: [] as Record<string, unknown>[],
    releases: [] as string[],
    /** the workspace session socket: every `auth:connect`, every heartbeat (with the connection it came on) */
    socketAuths: [] as string[],
    heartbeats: [] as { connection: number; leaseId: string }[],
    /** drops the open socket, as an API restart or a lost network does */
    closeSocket: undefined as (() => Promise<void>) | undefined,
    heartbeatSeconds: 20,
    /** lifetime of the next access token, and whether the refresh token is refused */
    tokenSeconds: 300,
    refreshRefused: false,
  };

  await page
    .context()
    .route(`${origin}/**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: (options.hostHtml ?? hostPage)(origin) }),
    );
  await page.context().route(`${DPHONE}/dphone/embed**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: shell(options.screenPopLevel ?? 'ids', options.ownerWindow),
    }),
  );
  await page.context().route(`${DPHONE}/dphone/embed/owner-policy**`, (route) => {
    server.ownerPolicyChecks += 1;
    return route.fulfill({ json: { allowed: server.ownerAllowed } });
  });
  await page
    .context()
    .route(`${DPHONE}/dphone/auth/callback**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: callbackPage }),
    );
  await page.context().route(`${ISSUER}/protocol/openid-connect/auth**`, (route) => {
    const url = new URL(route.request().url());
    const redirect = new URL(url.searchParams.get('redirect_uri')!);
    redirect.searchParams.set('code', 'e2e-code');
    redirect.searchParams.set('state', url.searchParams.get('state')!);
    // simulated login page: navigate again to the callback (a request that comes from a 302 does not go through Playwright's route)
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><script>location.replace(${JSON.stringify(redirect.toString())})</script>`,
    });
  });
  await page.context().route(`${ISSUER}/protocol/openid-connect/token`, (route) => {
    const refused =
      server.refreshRefused && route.request().postData()?.includes('grant_type=refresh_token');
    return route.fulfill({
      status: refused ? 400 : 200,
      json: refused
        ? { error: 'invalid_grant' }
        : {
            access_token: ACCESS_TOKEN,
            refresh_token: REFRESH_TOKEN,
            expires_in: server.tokenSeconds,
          },
      headers: { 'access-control-allow-origin': DPHONE },
    });
  });
  await page.context().route(`${DPHONE}/api/v1/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = request.headers();
    if (headers.authorization) server.authorization.add(headers.authorization);
    if (path === '/api/v1/me/work-session/takeover' && request.method() === 'POST') {
      server.takeovers.push(request.postDataJSON());
      server.lapsedHolder = undefined;
      server.lease = randomUUID();
      return route.fulfill({
        status: 201,
        json: {
          leaseId: server.lease,
          surface: 'embedded',
          hostOrigin: HOST,
          acquiredAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          ttlSeconds: 60,
          heartbeatSeconds: server.heartbeatSeconds,
        },
      });
    }
    if (path === '/api/v1/me/work-session') {
      if (request.method() === 'DELETE') {
        server.releases.push(headers['x-work-session-lease-id'] ?? '');
        server.lease = undefined;
        return route.fulfill({ status: 204 });
      }
      if (request.method() === 'GET') {
        if (server.lapsedHolder)
          return route.fulfill({ json: { enforced: true, holder: server.lapsedHolder } });
        // with Device Hub on the mock tells the truth about its open lease, as the real server does (a reload sees it)
        const holder =
          options.deviceHub && server.lease
            ? {
                leaseId: server.lease,
                surface: 'embedded',
                hostOrigin: HOST,
                acquiredAt: new Date().toISOString(),
                busy: server.state === 'ACTIVE' || server.state === 'WRAPUP',
              }
            : null;
        return route.fulfill({ json: { enforced: true, holder } });
      }
      if (request.method() === 'POST') {
        server.leaseBodies.push(request.postDataJSON());
        if (server.lapsedHolder)
          return route.fulfill({
            status: 409,
            json: { code: 'WORK_SESSION_HELD', holder: server.lapsedHolder },
          });
        // #1340 C1: the same embed after a reload gets its lease back (the real server checks user, surface and origin)
        const resume = (request.postDataJSON() as { resumeLeaseId?: string }).resumeLeaseId;
        if (options.deviceHub && server.lease && resume !== server.lease) {
          return route.fulfill({ status: 409, json: { code: 'WORK_SESSION_HELD' } });
        }
        server.lease = resume && resume === server.lease ? resume : randomUUID();
        return route.fulfill({
          status: 201,
          json: {
            leaseId: server.lease,
            surface: 'embedded',
            hostOrigin: HOST,
            acquiredAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            ttlSeconds: 60,
            heartbeatSeconds: server.heartbeatSeconds,
          },
        });
      }
      return route.fulfill({ status: 204 });
    }
    if (path.startsWith('/api/v1/workspace/agent/voice-devices')) {
      if (!options.deviceHub) return route.fulfill({ status: 404, json: {} });
      if (path.endsWith('/active')) {
        const body = request.postDataJSON() as { deviceId?: string };
        server.attachedDeviceId = request.method() === 'PUT' ? (body.deviceId ?? null) : null;
        if (request.method() === 'PUT') server.hubAttaches.push({ deviceId: body.deviceId! });
        return route.fulfill({ status: 204 });
      }
      if (path.endsWith('/commands')) {
        const body = request.postDataJSON() as { commandId: string; action: string };
        server.hubCommands.push({ headers, body });
        // an own dial stays ringing at the customer once the Agent's device answered
        if (body.action === 'accept') {
          if (server.dialled) server.deviceCall = 'ACTIVE';
          else server.state = 'ACTIVE';
        }
        if (body.action === 'hangup')
          server.state = server.dialled && server.state === 'ASSIGNED' ? 'NONE' : 'WRAPUP';
        return route.fulfill({ json: { commandId: body.commandId, outcome: 'APPLIED' } });
      }
      return route.fulfill({
        json: {
          devices: server.hubDevices.map((device) => ({
            ...device,
            appVersion: '1.0.0',
            status: device.online
              ? { sip: 'REGISTERED', microphone: 'READY', call: server.deviceCall, muted: false }
              : null,
            attached: device.deviceId === server.attachedDeviceId,
            lastSeenAt: new Date().toISOString(),
          })),
          attachedDeviceId: server.attachedDeviceId,
          leaseId: server.lease ?? null,
          simulatorEnabled: false,
        },
      });
    }
    if (path === '/api/v1/workspace/agent/availability') {
      const requested = request.postDataJSON()?.state as string | undefined;
      const accepted =
        headers['x-work-session-lease-id'] === server.lease &&
        (requested === 'AVAILABLE' || requested === 'OFFLINE');
      if (accepted && requested === 'OFFLINE') server.agentState = 'OFFLINE';
      return route.fulfill({
        status: accepted ? 200 : 403,
        json: accepted ? { state: requested } : { code: 'WORK_SESSION_CHANGED' },
      });
    }
    if (path === '/api/v1/workspace/agent/snapshot') {
      return route.fulfill({
        json: {
          agent: {
            id: 'agent-1000',
            displayName: 'Somchai Jaidee',
            extension: '1000',
            state: server.agentState,
          },
          interaction:
            server.state === 'NONE'
              ? null
              : {
                  ...interaction(server.state),
                  ...(server.interactionId ? { id: server.interactionId } : {}),
                  ...(server.dialled
                    ? {
                        direction: 'OUTBOUND',
                        caller: server.dialled,
                        clickToCall: true,
                        queue: null,
                        offerExpiresAt: null,
                      }
                    : {}),
                },
        },
      });
    }
    if (path === '/api/v1/workspace/agent/sip-credentials') {
      return route.fulfill({
        json: {
          leaseId: 'e2e-sip',
          extension: '1000',
          authorizationUsername: '1000',
          authorizationPassword: 'e2e-only',
          sipDomain: 'e2e.invalid',
          wssUrl: 'wss://e2e.invalid',
          telephonyNodeId: 'fs-e2e',
          iceServers: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      });
    }
    if (path === '/api/v1/workspace/agent/screen-pop') {
      const body = request.postDataJSON() as { requestId: string; interactionId: string };
      server.screenPops.push({ headers, body });
      return route.fulfill({
        json: {
          status: 'sent',
          hostOrigin: HOST,
          message: {
            v: 1,
            type: 'dphone.screenpop',
            requestId: body.requestId,
            level: 'ids',
            interactionId: body.interactionId,
            policyVersion: 'e1.screen-pop.disclosure/v1',
            decisionId: 'dec-pop',
            direction: 'INBOUND',
            callState: 'RINGING',
          },
        },
      });
    }
    if (path.endsWith('/dial-outcome')) {
      await new Promise((resolve) => setTimeout(resolve, server.dialOutcomeDelayMs));
      return server.dialOutcome
        ? route.fulfill({ json: { outcome: server.dialOutcome } })
        : route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
    }
    if (path === '/api/v1/workspace/agent/click-to-call') {
      const body = request.postDataJSON() as { requestId: string; number: string };
      server.clickToCalls.push({ headers, body });
      if (server.dialAccepted) {
        server.state = 'ASSIGNED';
        server.dialled = body.number;
      }
      return route.fulfill({
        json: {
          status: 'result',
          hostOrigin: HOST,
          message: {
            v: 1,
            type: 'dphone.call.result',
            requestId: body.requestId,
            ...(server.dialAccepted
              ? { status: 'dialing', blocked: false }
              : server.dialUnavailable
                ? { status: 'unavailable', blocked: false, reasonCode: server.dialUnavailable }
                : { status: 'blocked', blocked: true, reasonCode: 'QUIET_HOURS' }),
            decisionId: 'dec-call',
          },
        },
      });
    }
    if (path.endsWith('/wrapup')) {
      server.wrapups += 1;
      server.state = 'NONE';
      return route.fulfill({ status: 202, json: {} });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  let connections = 0;
  await page.context().routeWebSocket('**/api/v1/workspace-session', (ws) => {
    const connection = ++connections;
    server.closeSocket = () => ws.close({ code: 1012, reason: 'service restart' });
    server.sendWorkspaceEvent = (event) => ws.send(JSON.stringify(event));
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as { type: string; leaseId?: string };
      if (message.type === 'lease:heartbeat') {
        server.heartbeats.push({ connection, leaseId: message.leaseId! });
        ws.send(
          JSON.stringify({
            type: 'lease.active',
            leaseId: message.leaseId,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        );
      }
      if (message.type === 'auth:connect') {
        server.socketAuths.push(message.leaseId ?? '');
        ws.send(
          JSON.stringify({
            type: 'workspace.session',
            session: { routingEnabled: true, availability: 'AVAILABLE' },
            leaseId: message.leaseId,
          }),
        );
      }
    });
  });
  // E1.15: `<dphone-launcher>` from the release in the repo through the alias, like the API's `GET /embed/v1/...`
  await page.context().route(`${DPHONE}/embed/*/dphone-launcher.js`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      headers: { 'access-control-allow-origin': '*' },
      body: launcherRelease(new URL(route.request().url()).pathname.split('/')[2]!),
    }),
  );
  await page.goto(`${origin}${options.path ?? '/crm'}`);
  const frame = page.frameLocator('iframe[title="dphone"]');
  return { server, frame, origin };
}

export const messages = (page: Page) =>
  page.evaluate(() => (window as unknown as { __messages: { type: string }[] }).__messages);
export const dphoneFrame = (page: Page): Frame =>
  page.frames().find((frame) => frame.url().startsWith(`${DPHONE}/dphone/embed`))!;

export async function signIn(page: Page, frame: ReturnType<Page['frameLocator']>) {
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedAuth.signIn') }).click(),
  ]);
  await expect(frame.getByRole('status').first()).toHaveText(
    th('dphone:embedAuth.status.signed-in'),
  );
  await expect.poll(() => popup.isClosed()).toBe(true);
}
