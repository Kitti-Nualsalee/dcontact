/**
 * #1095: a small in-memory stand-in for the Web Chat, LINE and chat-settings APIs, used with page.route
 * (real permissions, revisions and the LINE token check are covered by the API integration)
 */
import type { Page, Route } from '@playwright/test';
import { homeNavigation } from './home-navigation.js';

export const tenantId = '7a33ac96-d87d-4ca4-ab75-f27e40e94a01';
export const queues = [
  { id: 'q-sales', name: 'Online Sales', teamName: 'Retail Support' },
  { id: 'q-line', name: 'LINE Support', teamName: 'Retail Support' },
  { id: 'q-support', name: 'General Support', teamName: null },
];
export const WIDGET_ID = '0b1e2c3d-0000-4000-8000-000000000001';
export const WIDGET_ID_2 = '0b1e2c3d-0000-4000-8000-000000000002';
export const LINE_ID = '1c2d3e4f-0000-4000-8000-000000000001';
export const NEW_ID = '9f9f9f9f-0000-4000-8000-000000000009';

type Row = Record<string, unknown> & { id: string; revision: number };

export interface MockState {
  /** null = the type is off in this deployment (404) */
  widgets: Row[] | null;
  channels: Row[] | null;
  chat: { revision: number; maxChatsPerAgent: number } | null;
  canEdit?: boolean;
  /** forced answer for create/update calls of Web Chat and LINE */
  failWrite?: { status: number; body?: unknown };
  /** forced answer for icon uploads */
  failIcon?: { status: number; body?: unknown };
  failChatWrite?: { status: number; body?: unknown };
  /** forced status for a list call */
  failList?: { webchat?: number; line?: number; chat?: number };
}

export interface Write {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  contentType?: string;
}

export const widget = (change: Partial<Row> = {}): Row => ({
  id: WIDGET_ID,
  revision: 4,
  updatedAt: '2026-12-01T03:00:00.000Z',
  displayName: 'Shop site',
  enabled: true,
  queueId: 'q-sales',
  allowedOrigins: ['https://shop.example.com'],
  greetingTh: 'Welcome',
  greetingEn: 'Hello',
  idleTimeoutSec: 900,
  hasIcon: false,
  iconUpdatedAt: null,
  ...change,
});

export const lineChannel = (change: Partial<Row> = {}): Row => ({
  id: LINE_ID,
  revision: 4,
  updatedAt: '2026-12-01T03:00:00.000Z',
  displayName: 'Shop LINE',
  botName: 'Demo Shop',
  enabled: true,
  queueId: 'q-line',
  lineChannelId: '1234567890',
  autoReplyText: 'We will be right with you',
  idleTimeoutSec: 900,
  hasChannelSecret: true,
  hasAccessToken: true,
  channelSecretHint: 'cdef',
  accessTokenHint: 'abcd',
  credentialsVerifiedAt: '2026-12-01T03:00:00.000Z',
  webhookPath: `/api/v1/line/webhook/${tenantId}/${LINE_ID}`,
  hasIcon: false,
  iconUpdatedAt: null,
  ...change,
});

// a 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
export const pngFile = (name = 'icon.png') => ({ name, mimeType: 'image/png', buffer: PNG });

const queueName = (id: unknown) => queues.find((queue) => queue.id === id)?.name ?? null;

export async function mockChannels(page: Page, state: MockState) {
  const writes: Write[] = [];
  const canEdit = () => state.canEdit ?? true;
  const lastSaved = { at: '2026-12-01T03:00:00.000Z', byName: 'Somying Admin' };

  const handle = (kind: 'webchat' | 'line') => async (route: Route) => {
    const request = route.request();
    const rows = kind === 'webchat' ? state.widgets : state.channels;
    const key = kind === 'webchat' ? 'widget' : 'channel';
    const list = kind === 'webchat' ? 'widgets' : 'channels';
    if (rows === null || state.failList?.[kind])
      return route.fulfill({ status: state.failList?.[kind] ?? 404, json: { code: 'NOT_FOUND' } });
    const url = new URL(request.url());
    const rest = url.pathname.split(kind === 'webchat' ? '/webchat/widgets' : '/line/channels')[1]!;
    const [, id, sub] = rest.split('/');
    const detail = (row: Row) => ({ tenantId, canEdit: canEdit(), [key]: row, lastSaved, queues });
    const body = request.method() === 'GET' ? undefined : request.postData();
    const json = () => (body && !sub ? (JSON.parse(body) as Record<string, unknown>) : undefined);
    if (request.method() !== 'GET')
      writes.push({
        method: request.method(),
        path: `${rest}`,
        body: json(),
        contentType: request.headers()['content-type'],
      });

    if (!id) {
      if (request.method() === 'GET')
        return route.fulfill({
          json: {
            tenantId,
            canEdit: canEdit(),
            [list]: rows.map((row) => ({ ...row, queueName: queueName(row.queueId) })),
            queues,
          },
        });
      if (state.failWrite)
        return route.fulfill({ status: state.failWrite.status, json: state.failWrite.body ?? {} });
      const input = json()!;
      const created: Row = {
        ...(kind === 'webchat' ? widget() : lineChannel()),
        hasChannelSecret: false,
        hasAccessToken: false,
        channelSecretHint: null,
        accessTokenHint: null,
        botName: '',
        credentialsVerifiedAt: null,
        ...input,
        id: NEW_ID,
        revision: 1,
        hasIcon: false,
        iconUpdatedAt: null,
        webhookPath: kind === 'line' ? `/api/v1/line/webhook/${tenantId}/${NEW_ID}` : null,
      };
      rows.push(applySecrets(created, input));
      return route.fulfill({ status: 201, json: detail(rows.at(-1)!) });
    }

    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
    if (sub === 'icon') {
      if (request.method() === 'GET')
        return row.hasIcon
          ? route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
          : route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
      if (state.failIcon && request.method() === 'PUT')
        return route.fulfill({ status: state.failIcon.status, json: state.failIcon.body ?? {} });
      row.hasIcon = request.method() === 'PUT';
      row.iconUpdatedAt = row.hasIcon ? new Date().toISOString() : null;
      return route.fulfill({ json: detail(row) });
    }
    if (request.method() === 'GET') return route.fulfill({ json: detail(row) });
    if (state.failWrite)
      return route.fulfill({ status: state.failWrite.status, json: state.failWrite.body ?? {} });
    const input = json()!;
    const { expectedRevision, ...fields } = input;
    void expectedRevision;
    Object.assign(row, applySecrets({ ...row, ...fields } as Row, input), {
      revision: row.revision + 1,
    });
    return route.fulfill({ json: detail(row) });
  };

  const applySecrets = (row: Row, input: Record<string, unknown>): Row => {
    const next: Row = { ...row };
    delete next.channelSecret;
    delete next.accessToken;
    if (typeof input.channelSecret === 'string') {
      next.hasChannelSecret = true;
      next.channelSecretHint = input.channelSecret.slice(-4);
    }
    if (typeof input.accessToken === 'string') {
      next.hasAccessToken = true;
      next.accessTokenHint = input.accessToken.slice(-4);
      next.botName = 'Demo Shop';
      next.credentialsVerifiedAt = '2026-12-01T04:00:00.000Z';
    }
    return next;
  };

  // the shell with its menu (and the toast region) needs a navigation answer
  await page.route('**/api/v1/me/navigation**', (route) =>
    route.fulfill({ json: navigationWithChannels() }),
  );
  await page.route('**/api/v1/webchat/widgets**', handle('webchat'));
  await page.route('**/api/v1/line/channels**', handle('line'));
  await page.route('**/api/v1/chat/settings', (route) => {
    const request = route.request();
    if (state.chat === null || (request.method() === 'GET' && state.failList?.chat))
      return route.fulfill({
        status: state.failList?.chat ?? 404,
        json: { code: 'NOT_FOUND' },
      });
    const answer = () => ({
      tenantId,
      canEdit: canEdit(),
      settings: state.chat,
      lastSaved: { at: '2026-12-01T03:00:00.000Z', byName: 'Somying Admin' },
    });
    if (request.method() === 'GET') return route.fulfill({ json: answer() });
    const input = request.postDataJSON() as { expectedRevision: number; maxChatsPerAgent: number };
    writes.push({ method: 'PUT', path: '/chat/settings', body: input });
    if (state.failChatWrite)
      return route.fulfill({
        status: state.failChatWrite.status,
        json: state.failChatWrite.body ?? {},
      });
    state.chat = { revision: state.chat.revision + 1, maxChatsPerAgent: input.maxChatsPerAgent };
    return route.fulfill({ json: answer() });
  });
  return writes;
}

/** the registry lists the menu item only when a chat flag is on, so add it to the fixture */
export function navigationWithChannels() {
  const navigation = homeNavigation(['admin']);
  return {
    ...navigation,
    apps: [
      ...navigation.apps,
      {
        id: 'customer-channels',
        groupId: 'settings',
        labelKey: 'navigation.apps.customerChannels',
        hostApp: 'console',
        path: '/?view=customer-channels',
      },
    ],
    areas: navigation.areas.map((area) =>
      area.id === 'integrations'
        ? {
            ...area,
            sections: [
              ...area.sections,
              {
                id: 'channels',
                labelKey: 'navigation.sections.channels',
                items: [{ appId: 'customer-channels' }],
              },
            ],
          }
        : area,
    ),
  };
}
