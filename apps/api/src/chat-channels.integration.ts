import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { jpegOf, pngOf, webpOf } from './chat-channel-fixtures.js';
import { AccountSecretBox } from './account-identity.js';
import { readChatSettings, saveChatSettings } from './chat-settings.js';
import {
  clearLineChannelIcon,
  createLineChannel,
  listLineChannels,
  readLineChannel,
  readLineChannelById,
  readLineChannelIcon,
  saveLineChannel,
  setLineChannelIcon,
  updateLineChannel,
} from './line-chat-channel.js';
import type { LineChatClient } from './line-chat-client.js';
import { WebchatError } from './webchat-errors.js';
import { WebchatHub } from './webchat-hub.js';
import { WebchatService } from './webchat-service.js';
import {
  clearWebchatWidgetIcon,
  createWebchatWidget,
  listWebchatWidgets,
  readWebchatWidget,
  readWebchatWidgetById,
  readWebchatWidgetIcon,
  saveWebchatWidget,
  setWebchatWidgetIcon,
  updateWebchatWidget,
} from './webchat-widget.js';

/** #1095 several web chat widgets and LINE Official Accounts per tenant, with names, icons and one chat limit. */

const owner = new PrismaClient();
// The application role does not bypass RLS, as in production.
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});
after(async () => {
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

const box = new AccountSecretBox(randomBytes(32).toString('base64'));
const SECRET = 'a'.repeat(32);
const TOKEN = 'line-token-0123456789abcdefghij';
// each token is its own bot, so a test can add a second Official Account
const tokenOf = (n: number) => `line-token-${String(n).padStart(10, '0')}abcdefghij`;
const client = {
  botInfo: async (token: string) =>
    token.startsWith('line-token-')
      ? { userId: `U${Buffer.from(token).toString('hex').slice(0, 32)}`, displayName: 'Demo Shop' }
      : null,
} as unknown as LineChatClient;
const deps = { box, client };

const PNG = pngOf(32, 32);
const JPEG = jpegOf(32, 32);
const WEBP = webpOf('VP8X', 32, 32);

const code = (expected: string) => (error: unknown) =>
  error instanceof WebchatError && error.code === expected;

async function user(
  tenantId: string,
  teamId: string | null,
  role: 'AGENT' | 'SUPERVISOR' | 'ADMIN',
) {
  const id = randomUUID();
  await owner.user.create({
    data: {
      id,
      tenantId,
      teamId,
      role,
      displayName: `${role} ${id.slice(0, 4)}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  if (role === 'AGENT')
    await owner.agentStateLog.create({ data: { tenantId, userId: id, state: 'AVAILABLE' } });
  return { tenantId, userId: id };
}

async function fixture(agents = 1) {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `multi-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Chat' } });
  await owner.queue.create({
    data: { id: queueId, tenantId, teamId, name: 'Chat queue', channels: ['WEBCHAT', 'LINE'] },
  });
  const admin = await user(tenantId, null, 'ADMIN');
  const supervisor = await user(tenantId, teamId, 'SUPERVISOR');
  const agentUsers = [];
  for (let index = 0; index < agents; index++)
    agentUsers.push(await user(tenantId, teamId, 'AGENT'));
  const widgetBody = (over: Record<string, unknown> = {}) => ({
    displayName: 'Shop site',
    enabled: true,
    queueId,
    allowedOrigins: ['https://shop.test'],
    greetingTh: '',
    greetingEn: '',
    idleTimeoutSec: 600,
    ...over,
  });
  const lineBody = (over: Record<string, unknown> = {}) => ({
    displayName: 'Shop LINE',
    enabled: true,
    queueId,
    lineChannelId: '1650000001',
    channelSecret: SECRET,
    accessToken: TOKEN,
    autoReplyText: '',
    idleTimeoutSec: 1800,
    ...over,
  });
  return { tenantId, teamId, queueId, admin, supervisor, agents: agentUsers, widgetBody, lineBody };
}

test('a tenant has several widgets with their own names; the list shows what the table needs', async () => {
  const f = await fixture();
  const first = await createWebchatWidget(application, f.admin, f.widgetBody(), 'test');
  const second = await createWebchatWidget(
    application,
    f.admin,
    f.widgetBody({ displayName: '  Blog  ', allowedOrigins: ['https://blog.test'] }),
    'test',
  );
  assert.equal(second.widget.displayName, 'Blog');
  assert.notEqual(first.widget.id, second.widget.id);
  const list = await listWebchatWidgets(application, f.supervisor);
  assert.equal(list.canEdit, false);
  assert.deepEqual(
    list.widgets.map((w) => [w.displayName, w.queueName, w.hasIcon, w.enabled, w.revision]),
    [
      ['Shop site', 'Chat queue', false, true, 1],
      ['Blog', 'Chat queue', false, true, 1],
    ],
  );
  assert.deepEqual(list.widgets[1]!.allowedOrigins, ['https://blog.test']);
  assert.ok(list.widgets[0]!.updatedAt);

  // update by id with the revision; a stale revision is refused
  const renamed = await updateWebchatWidget(
    application,
    f.admin,
    second.widget.id!,
    { ...f.widgetBody({ displayName: 'Blog 2' }), expectedRevision: 1 },
    'test',
  );
  assert.equal(renamed.widget.revision, 2);
  await assert.rejects(
    updateWebchatWidget(
      application,
      f.admin,
      second.widget.id!,
      { ...f.widgetBody(), expectedRevision: 1 },
      'test',
    ),
    code('REVISION_CONFLICT'),
  );
  const audit = await owner.webchatWidgetAuditEvent.findMany({
    where: { tenantId: f.tenantId, widgetId: second.widget.id! },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    audit.map((row) => row.action),
    ['CREATED', 'UPDATED'],
  );
  assert.deepEqual(audit[1]!.changedKeys, ['allowedOrigins', 'displayName']);

  // names: empty, too long and control characters are refused; a Supervisor and an Agent cannot write
  for (const displayName of ['', '   ', 'x'.repeat(61), 'a\nb', 'a\u0007b', 5])
    await assert.rejects(
      createWebchatWidget(application, f.admin, f.widgetBody({ displayName }), 'test'),
      code('VALIDATION_FAILED'),
    );
  await assert.rejects(
    createWebchatWidget(application, f.supervisor, f.widgetBody(), 'test'),
    code('FORBIDDEN'),
  );
  await assert.rejects(listWebchatWidgets(application, f.agents[0]!), code('FORBIDDEN'));
  await assert.rejects(
    readWebchatWidgetById(application, f.admin, randomUUID()),
    code('NOT_FOUND'),
  );
});

test("another tenant sees and changes none of a tenant's channels, and the database agrees", async () => {
  const a = await fixture();
  const b = await fixture();
  const widget = await createWebchatWidget(application, a.admin, a.widgetBody(), 'test');
  const line = await createLineChannel(application, deps, a.admin, a.lineBody(), 'test');
  await setWebchatWidgetIcon(application, a.admin, widget.widget.id!, { bytes: PNG }, 'test');

  assert.deepEqual((await listWebchatWidgets(application, b.admin)).widgets, []);
  assert.deepEqual((await listLineChannels(application, b.admin)).channels, []);
  await assert.rejects(
    readWebchatWidgetById(application, b.admin, widget.widget.id!),
    code('NOT_FOUND'),
  );
  await assert.rejects(
    updateWebchatWidget(
      application,
      b.admin,
      widget.widget.id!,
      { ...b.widgetBody(), expectedRevision: 1 },
      'test',
    ),
    code('NOT_FOUND'),
  );
  await assert.rejects(
    updateLineChannel(
      application,
      deps,
      b.admin,
      line.channel.id!,
      { ...b.lineBody(), expectedRevision: 1 },
      'test',
    ),
    code('NOT_FOUND'),
  );
  await assert.rejects(
    setWebchatWidgetIcon(application, b.admin, widget.widget.id!, { bytes: PNG }, 'test'),
    code('NOT_FOUND'),
  );
  assert.equal(await readWebchatWidgetIcon(application, b.admin, widget.widget.id!, 'STAFF'), null);
  assert.equal(await readLineChannelIcon(application, b.admin, line.channel.id!, 'STAFF'), null);
  // the row level security of the application role hides the rows even from a query that asks for them
  const seen = await withTenantDatabaseTransaction(application, b.tenantId, async (tx) => ({
    widgets: await tx.webchatWidget.count({ where: { id: widget.widget.id! } }),
    channels: await tx.lineChannel.count({ where: { id: line.channel.id! } }),
  }));
  assert.deepEqual(seen, { widgets: 0, channels: 0 });
});

test('an icon is checked by its bytes and its size; the type a client declares is never trusted', async () => {
  const f = await fixture();
  const widget = (await createWebchatWidget(application, f.admin, f.widgetBody(), 'test')).widget;
  const set = (bytes: Buffer, declaredType?: string) =>
    setWebchatWidgetIcon(application, f.admin, widget.id!, { bytes, declaredType }, 'test');

  for (const [bytes, type] of [
    [PNG, 'image/png'],
    [JPEG, 'image/jpeg'],
    [WEBP, 'image/webp'],
  ] as const) {
    const saved = await set(bytes, type);
    assert.equal(saved.widget.hasIcon, true);
    const icon = await readWebchatWidgetIcon(application, f.supervisor, widget.id!, 'STAFF');
    assert.equal(icon?.mime, type);
    assert.deepEqual(Buffer.from(icon!.bytes), bytes);
  }
  // an Agent may read it too (the Workspace shows it), but nobody else in the tenant roles
  assert.ok(await readWebchatWidgetIcon(application, f.agents[0]!, widget.id!, 'AGENT'));
  await assert.rejects(
    readWebchatWidgetIcon(application, f.agents[0]!, widget.id!, 'STAFF'),
    code('FORBIDDEN'),
  );

  // an icon change does not make a form open elsewhere stale
  assert.equal((await readWebchatWidgetById(application, f.admin, widget.id!)).widget.revision, 1);

  // a page, a GIF, an empty body and a file labelled as another type are refused
  await assert.rejects(
    set(Buffer.from('<html><script>alert(1)</script>'), 'image/png'),
    code('ICON_TYPE_REJECTED'),
  );
  await assert.rejects(set(Buffer.from('GIF89a....'), 'image/png'), code('ICON_TYPE_REJECTED'));
  await assert.rejects(set(Buffer.alloc(0), 'image/png'), code('ICON_TYPE_REJECTED'));
  await assert.rejects(set(PNG, 'image/jpeg'), code('ICON_TYPE_REJECTED'));
  await assert.rejects(set(PNG, 'text/html'), code('ICON_TYPE_REJECTED'));
  await assert.rejects(set(pngOf(32, 32, 65_536), 'image/png'), code('ICON_TOO_LARGE'));
  // exactly 64 KB is allowed
  await set(pngOf(32, 32, 65_536 - PNG.length + 8));
  // the Supervisor cannot change it
  await assert.rejects(
    setWebchatWidgetIcon(application, f.supervisor, widget.id!, { bytes: PNG }, 'test'),
    code('FORBIDDEN'),
  );

  // the audit says an icon changed and keeps no bytes
  const audit = await owner.webchatWidgetAuditEvent.findMany({
    where: { tenantId: f.tenantId, widgetId: widget.id! },
  });
  assert.ok(audit.some((row) => row.changedKeys.includes('icon')));
  assert.ok(!JSON.stringify(audit.map((row) => [row.before, row.after])).includes('"icon"'));

  const cleared = await clearWebchatWidgetIcon(application, f.admin, widget.id!, 'test');
  assert.equal(cleared.widget.hasIcon, false);
  assert.equal(await readWebchatWidgetIcon(application, f.admin, widget.id!, 'STAFF'), null);

  // the database holds the same rules: a type outside the three, or a type without bytes, cannot be stored
  await assert.rejects(
    owner.$executeRaw`UPDATE webchat_widgets SET icon = ${PNG}, icon_mime = 'image/gif' WHERE id = ${widget.id!}::uuid`,
  );
  await assert.rejects(
    owner.$executeRaw`UPDATE webchat_widgets SET icon_mime = 'image/png' WHERE id = ${widget.id!}::uuid`,
  );
  await assert.rejects(
    owner.$executeRaw`UPDATE webchat_widgets SET display_name = '' WHERE id = ${widget.id!}::uuid`,
  );
});

test('a visitor sees the icon of a switched on widget only, and the version travels with the embed answer', async () => {
  const f = await fixture();
  const b = await fixture();
  const service = new WebchatService(application, new WebchatHub());
  const widget = (await createWebchatWidget(application, f.admin, f.widgetBody(), 'test')).widget;
  const plain = (
    await createWebchatWidget(
      application,
      f.admin,
      f.widgetBody({ displayName: 'Plain', allowedOrigins: ['https://plain.test'] }),
      'test',
    )
  ).widget;

  // no icon yet: nothing to serve and no version to put in a URL
  assert.equal(await service.publicIcon(f.tenantId, widget.id!), null);
  assert.equal((await service.embedPolicy(f.tenantId, widget.id!))?.iconUpdatedAt, null);

  const saved = await setWebchatWidgetIcon(
    application,
    f.admin,
    widget.id!,
    { bytes: PNG },
    'test',
  );
  const icon = await service.publicIcon(f.tenantId, widget.id!);
  assert.equal(icon?.mime, 'image/png');
  assert.deepEqual(Buffer.from(icon!.bytes!), PNG);
  assert.equal(icon!.updatedAt.toISOString(), saved.widget.iconUpdatedAt);
  assert.equal(
    (await service.embedPolicy(f.tenantId, widget.id!))?.iconUpdatedAt,
    saved.widget.iconUpdatedAt,
  );
  assert.equal(
    (await service.bootstrap(f.tenantId, widget.id!)).iconUpdatedAt,
    saved.widget.iconUpdatedAt,
  );
  // a copy that is still current is confirmed without reading the bytes
  const current = await service.publicIcon(f.tenantId, widget.id!, () => true);
  assert.equal(current?.bytes, null);
  assert.equal(current?.updatedAt.toISOString(), saved.widget.iconUpdatedAt);
  // the other widget of the same tenant keeps its own (absent) icon
  assert.equal(await service.publicIcon(f.tenantId, plain.id!), null);
  // another tenant's id with this widget id finds nothing, under the row level security of the app role
  assert.equal(await service.publicIcon(b.tenantId, widget.id!), null);

  // a widget switched off shows nothing, like one that does not exist
  await updateWebchatWidget(
    application,
    f.admin,
    widget.id!,
    { ...f.widgetBody(), enabled: false, expectedRevision: saved.widget.revision },
    'test',
  );
  assert.equal(await service.publicIcon(f.tenantId, widget.id!), null);

  // a tenant that is not in service (still being set up) shows nothing either
  const provisioning = randomUUID();
  const provisioningWidget = randomUUID();
  const provisioningQueue = randomUUID();
  await owner.tenant.create({
    data: {
      id: provisioning,
      name: 'Setting up',
      slug: `~pv-${provisioning}`,
      sipDomain: `~pv-${provisioning}`,
      lifecycleStatus: 'PROVISIONING',
    },
  });
  await owner.queue.create({
    data: { id: provisioningQueue, tenantId: provisioning, name: 'Chat', channels: ['WEBCHAT'] },
  });
  await owner.webchatWidget.create({
    data: {
      tenantId: provisioning,
      id: provisioningWidget,
      enabled: true,
      queueId: provisioningQueue,
      allowedOrigins: ['https://shop.test'],
      icon: PNG,
      iconMime: 'image/png',
      iconUpdatedAt: new Date(),
    },
  });
  assert.equal(await service.publicIcon(provisioning, provisioningWidget), null);
});

test('a tenant has several LINE Official Accounts; the same one cannot be added twice; icons work like widgets', async () => {
  const f = await fixture();
  const first = await createLineChannel(application, deps, f.admin, f.lineBody(), 'test');
  const second = await createLineChannel(
    application,
    deps,
    f.admin,
    f.lineBody({ displayName: 'Second OA', lineChannelId: '1650000002', accessToken: tokenOf(2) }),
    'test',
  );
  assert.equal(first.channel.botName, 'Demo Shop');
  assert.equal(first.channel.displayName, 'Shop LINE');
  assert.notEqual(first.channel.webhookPath, second.channel.webhookPath);
  await assert.rejects(
    createLineChannel(application, deps, f.admin, f.lineBody({ accessToken: tokenOf(3) }), 'test'),
    code('DUPLICATE_LINE_CHANNEL'),
  );
  await assert.rejects(
    updateLineChannel(
      application,
      deps,
      f.admin,
      second.channel.id!,
      {
        ...f.lineBody({ lineChannelId: '1650000001', accessToken: tokenOf(4) }),
        expectedRevision: 1,
      },
      'test',
    ),
    code('DUPLICATE_LINE_CHANNEL'),
  );
  // keeping its own Channel ID on a save is fine, and a save without secrets keeps the stored ones
  const {
    channelSecret: _s,
    accessToken: _t,
    ...noSecrets
  } = f.lineBody({ displayName: 'Second renamed', lineChannelId: '1650000002' });
  const saved = await updateLineChannel(
    application,
    deps,
    f.admin,
    second.channel.id!,
    { ...noSecrets, expectedRevision: 1 },
    'test',
  );
  assert.equal(saved.channel.displayName, 'Second renamed');
  assert.equal(saved.channel.hasChannelSecret, true);
  await assert.rejects(
    updateLineChannel(
      application,
      deps,
      f.admin,
      second.channel.id!,
      { ...noSecrets, expectedRevision: 1 },
      'test',
    ),
    code('REVISION_CONFLICT'),
  );
  const list = await listLineChannels(application, f.supervisor);
  assert.deepEqual(
    list.channels.map((c) => [c.displayName, c.botName, c.queueName, c.hasIcon]),
    [
      ['Shop LINE', 'Demo Shop', 'Chat queue', false],
      ['Second renamed', 'Demo Shop', 'Chat queue', false],
    ],
  );
  assert.ok(!JSON.stringify(list).includes(SECRET) && !JSON.stringify(list).includes(TOKEN));

  await setLineChannelIcon(
    application,
    f.admin,
    first.channel.id!,
    { bytes: PNG, declaredType: 'image/png' },
    'test',
  );
  assert.equal(
    (await readLineChannelById(application, f.supervisor, first.channel.id!)).channel.hasIcon,
    true,
  );
  await assert.rejects(
    setLineChannelIcon(
      application,
      f.admin,
      first.channel.id!,
      { bytes: Buffer.from('GIF89a') },
      'test',
    ),
    code('ICON_TYPE_REJECTED'),
  );
  await assert.rejects(
    setLineChannelIcon(
      application,
      f.admin,
      first.channel.id!,
      { bytes: pngOf(32, 32, 70_000) },
      'test',
    ),
    code('ICON_TOO_LARGE'),
  );
  await clearLineChannelIcon(application, f.admin, first.channel.id!, 'test');
  assert.equal(await readLineChannelIcon(application, f.admin, first.channel.id!, 'STAFF'), null);
  const audits = await owner.lineChannelAuditEvent.findMany({ where: { tenantId: f.tenantId } });
  assert.ok(!JSON.stringify(audits).includes(SECRET) && !JSON.stringify(audits).includes(TOKEN));
});

test('the singular calls of the current Console still work on the oldest widget and channel', async () => {
  const f = await fixture();
  const empty = await readWebchatWidget(application, f.admin);
  assert.equal(empty.widget.id, null);
  assert.equal(empty.widget.maxChatsPerAgent, 3);
  const created = await saveWebchatWidget(
    application,
    f.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: f.queueId,
      allowedOrigins: ['https://old.test'],
      greetingTh: '',
      greetingEn: '',
      maxChatsPerAgent: 5,
      idleTimeoutSec: 600,
    },
    'test',
  );
  assert.equal(created.widget.displayName, 'Web Chat');
  assert.equal(created.widget.maxChatsPerAgent, 5);
  // the limit went to the tenant setting
  assert.equal((await readChatSettings(application, f.supervisor)).settings.maxChatsPerAgent, 5);
  // a second widget does not change what the singular call answers
  await createWebchatWidget(application, f.admin, f.widgetBody({ displayName: 'Later' }), 'test');
  const read = await readWebchatWidget(application, f.admin);
  assert.equal(read.widget.id, created.widget.id);
  assert.equal(read.widget.revision, 1);

  const emptyLine = await readLineChannel(application, f.admin);
  assert.equal(emptyLine.channel.id, null);
  const line = await saveLineChannel(
    application,
    deps,
    f.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: f.queueId,
      lineChannelId: '',
      channelSecret: SECRET,
      accessToken: TOKEN,
      autoReplyText: '',
      idleTimeoutSec: 600,
    },
    'test',
  );
  // no name was sent: a new channel is named after its bot
  assert.equal(line.channel.displayName, 'Demo Shop');
  await createLineChannel(
    application,
    deps,
    f.admin,
    f.lineBody({ accessToken: tokenOf(5) }),
    'test',
  );
  assert.equal((await readLineChannel(application, f.admin)).channel.id, line.channel.id);
});

test('the chat limit is a tenant setting: read by the Supervisor, saved by the Admin, audited', async () => {
  const f = await fixture();
  const initial = await readChatSettings(application, f.supervisor);
  assert.deepEqual(initial.settings, { revision: 0, maxChatsPerAgent: 3 });
  assert.equal(initial.canEdit, false);
  await assert.rejects(
    saveChatSettings(application, f.supervisor, { expectedRevision: 0, maxChatsPerAgent: 4 }, 't'),
    code('FORBIDDEN'),
  );
  await assert.rejects(readChatSettings(application, f.agents[0]!), code('FORBIDDEN'));
  for (const maxChatsPerAgent of [0, 11, 2.5, '3'])
    await assert.rejects(
      saveChatSettings(application, f.admin, { expectedRevision: 0, maxChatsPerAgent }, 't'),
      code('VALIDATION_FAILED'),
    );
  const saved = await saveChatSettings(
    application,
    f.admin,
    { expectedRevision: 0, maxChatsPerAgent: 4 },
    'test',
  );
  assert.deepEqual(saved.settings, { revision: 1, maxChatsPerAgent: 4 });
  await assert.rejects(
    saveChatSettings(application, f.admin, { expectedRevision: 0, maxChatsPerAgent: 6 }, 't'),
    code('REVISION_CONFLICT'),
  );
  const audit = await owner.tenantChatSettingsAuditEvent.findMany({
    where: { tenantId: f.tenantId },
  });
  assert.deepEqual(
    audit.map((row) => [row.action, row.changedKeys]),
    [['CREATED', ['maxChatsPerAgent']]],
  );
  // another tenant keeps its own default
  const other = await fixture();
  assert.equal((await readChatSettings(application, other.admin)).settings.maxChatsPerAgent, 3);
});

test("each chat closes by its own widget's timeout, shows its channel name, and one Agent limit covers all channels", async () => {
  const f = await fixture();
  const quick = (
    await createWebchatWidget(
      application,
      f.admin,
      f.widgetBody({ displayName: 'Quick site', idleTimeoutSec: 120 }),
      'test',
    )
  ).widget;
  const slow = (
    await createWebchatWidget(
      application,
      f.admin,
      f.widgetBody({
        displayName: 'Slow site',
        idleTimeoutSec: 3600,
        allowedOrigins: ['https://slow.test'],
      }),
      'test',
    )
  ).widget;
  await setWebchatWidgetIcon(application, f.admin, quick.id!, { bytes: PNG }, 'test');
  await saveChatSettings(
    application,
    f.admin,
    { expectedRevision: 0, maxChatsPerAgent: 2 },
    'test',
  );

  let now = new Date();
  const service = new WebchatService(application, new WebchatHub(), { now: () => now });
  const [agent] = f.agents;
  const open = async (widgetId: string, origin: string) => {
    const session = await service.startSession(f.tenantId, widgetId, { origin, locale: 'th' });
    await service.visitorSend(f.tenantId, session.sessionId, session.token, {
      clientMessageId: randomUUID(),
      text: 'hello',
    });
    await service.settled();
    await service.tick(f.tenantId);
    return session;
  };
  const a = await open(quick.id!, 'https://shop.test');
  const b = await open(slow.id!, 'https://slow.test');
  // a third chat finds the Agent full: the limit is the tenant's, not a widget's
  const c = await open(quick.id!, 'https://shop.test');
  const held = await service.agentChats(agent!);
  assert.equal(held.maxChatsPerAgent, 2);
  assert.equal(held.chats.length, 2);
  assert.deepEqual(
    held.chats.map((chat) => [chat.channelName, chat.channelId, chat.channelHasIcon]).sort(),
    [
      ['Quick site', quick.id, true],
      ['Slow site', slow.id, false],
    ].sort(),
  );
  // the icon version travels with each chat, so the Workspace can tell a changed icon from a cached one
  const versions = new Map(held.chats.map((chat) => [chat.channelId, chat.channelIconUpdatedAt]));
  assert.equal(versions.get(slow.id!), null);
  assert.match(versions.get(quick.id!)!, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    await owner.interaction.count({ where: { tenantId: f.tenantId, state: 'QUEUED' } }),
    1,
  );

  for (const chat of held.chats) await service.agentAccept(agent!, chat.interactionId);
  for (const chat of held.chats)
    await service.agentSend(agent!, chat.interactionId, {
      commandId: randomUUID(),
      text: 'How can I help?',
    });
  // 3 minutes of silence with every page open: the 2 minute widget closes its chat, the hour one does not
  for (let minute = 0; minute < 3; minute++) {
    now = new Date(now.getTime() + 60_000);
    for (const session of [a, b, c])
      await service
        .sessionState(f.tenantId, session.sessionId, session.token, {})
        .catch(() => null);
    await service.tick(f.tenantId);
  }
  const ended = await owner.webchatSession.findMany({
    where: { tenantId: f.tenantId, id: { in: [a.sessionId, b.sessionId] } },
    select: { id: true, endReason: true },
  });
  assert.equal(ended.find((row) => row.id === a.sessionId)?.endReason, 'IDLE_TIMEOUT');
  assert.equal(ended.find((row) => row.id === b.sessionId)?.endReason, null);
});

test('replacing an icon is audited, a too large picture is refused, and the tenant setting is isolated', async () => {
  const a = await fixture();
  const b = await fixture();
  const widget = (await createWebchatWidget(application, a.admin, a.widgetBody(), 'test')).widget;
  const line = (await createLineChannel(application, deps, a.admin, a.lineBody(), 'test')).channel;
  await setWebchatWidgetIcon(application, a.admin, widget.id!, { bytes: PNG }, 'test');
  await setWebchatWidgetIcon(application, a.admin, widget.id!, { bytes: JPEG }, 'test');
  await setLineChannelIcon(application, a.admin, line.id!, { bytes: PNG }, 'test');
  await setLineChannelIcon(application, a.admin, line.id!, { bytes: WEBP }, 'test');
  const widgetAudit = await owner.webchatWidgetAuditEvent.findMany({
    where: { tenantId: a.tenantId },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    widgetAudit.map((row) => row.changedKeys.includes('icon')),
    [false, true, true],
  );
  const lineAudit = await owner.lineChannelAuditEvent.findMany({
    where: { tenantId: a.tenantId },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    lineAudit.map((row) => row.changedKeys.includes('icon')),
    [false, true, true],
  );
  await assert.rejects(
    setWebchatWidgetIcon(application, a.admin, widget.id!, { bytes: pngOf(1025, 8) }, 'test'),
    code('ICON_DIMENSIONS_REJECTED'),
  );
  await assert.rejects(
    setLineChannelIcon(application, a.admin, line.id!, { bytes: jpegOf(8, 4096) }, 'test'),
    code('ICON_DIMENSIONS_REJECTED'),
  );
  await assert.rejects(
    owner.$executeRaw`UPDATE webchat_widgets SET icon_updated_at = NULL WHERE id = ${widget.id!}::uuid`,
  );

  // tenant B sees none of A's chat settings, audit or icons
  await saveChatSettings(
    application,
    a.admin,
    { expectedRevision: 0, maxChatsPerAgent: 5 },
    'test',
  );
  const seen = await withTenantDatabaseTransaction(application, b.tenantId, async (tx) => ({
    settings: await tx.tenantChatSettings.count({ where: { tenantId: a.tenantId } }),
    audit: await tx.tenantChatSettingsAuditEvent.count({ where: { tenantId: a.tenantId } }),
  }));
  assert.deepEqual(seen, { settings: 0, audit: 0 });
  assert.equal(await readWebchatWidgetIcon(application, b.agents[0]!, widget.id!, 'AGENT'), null);
  assert.equal(await readLineChannelIcon(application, b.agents[0]!, line.id!, 'AGENT'), null);
  // the application role cannot rewrite or delete the audit
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.tenantChatSettingsAuditEvent.updateMany({ where: {}, data: { correlationId: 'x' } }),
    ),
  );
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.tenantChatSettingsAuditEvent.deleteMany({ where: {} }),
    ),
  );
});

test('one bot is one Official Account, and a tenant has at most 50 channels of a type', async () => {
  const f = await fixture();
  await createLineChannel(application, deps, f.admin, f.lineBody(), 'test');
  // the same token (so the same bot) under another Channel ID is the same account
  await assert.rejects(
    createLineChannel(
      application,
      deps,
      f.admin,
      f.lineBody({ lineChannelId: '1650000099' }),
      'test',
    ),
    (error: unknown) =>
      error instanceof WebchatError &&
      error.code === 'DUPLICATE_LINE_CHANNEL' &&
      error.detail.field === 'accessToken',
  );
  await assert.rejects(
    owner.$executeRaw`INSERT INTO line_channels (tenant_id, display_name, bot_user_id) SELECT tenant_id, 'dup', bot_user_id FROM line_channels WHERE tenant_id = ${f.tenantId}::uuid`,
  );

  for (let index = 0; index < 49; index++)
    await owner.webchatWidget.create({ data: { tenantId: f.tenantId, displayName: `w${index}` } });
  await createWebchatWidget(application, f.admin, f.widgetBody(), 'test');
  await assert.rejects(
    createWebchatWidget(application, f.admin, f.widgetBody(), 'test'),
    code('CHANNEL_LIMIT_REACHED'),
  );
  for (let index = 0; index < 49; index++)
    await owner.lineChannel.create({ data: { tenantId: f.tenantId, displayName: `l${index}` } });
  await assert.rejects(
    createLineChannel(
      application,
      deps,
      f.admin,
      f.lineBody({
        lineChannelId: '1650000077',
        enabled: false,
        accessToken: undefined,
        channelSecret: undefined,
      }),
      'test',
    ),
    code('CHANNEL_LIMIT_REACHED'),
  );
});

test('a create retried with the same client id returns the channel it made and makes no second one', async () => {
  const f = await fixture();
  const other = await fixture();
  const id = randomUUID();
  let replays = 0;
  const first = await createWebchatWidget(
    application,
    f.admin,
    f.widgetBody({ id }),
    'test',
    () => replays++,
  );
  assert.equal(first.widget.id, id);
  assert.equal(replays, 0);
  // the retry may even differ in its body: the widget that exists is what comes back
  const again = await createWebchatWidget(
    application,
    f.admin,
    f.widgetBody({ id, displayName: 'Changed' }),
    'test',
    () => replays++,
  );
  assert.equal(replays, 1);
  assert.equal(again.widget.id, id);
  assert.equal(again.widget.displayName, 'Shop site');
  assert.equal(await owner.webchatWidget.count({ where: { tenantId: f.tenantId } }), 1);
  assert.equal(await owner.webchatWidgetAuditEvent.count({ where: { tenantId: f.tenantId } }), 1);
  // a Supervisor cannot read a widget through a create
  await assert.rejects(
    createWebchatWidget(application, f.supervisor, f.widgetBody({ id }), 'test'),
    code('FORBIDDEN'),
  );
  // the key is (tenant, id): the same id in another tenant is another widget and shows nothing of the first
  const foreign = await createWebchatWidget(
    application,
    other.admin,
    other.widgetBody({ id, displayName: 'Other tenant' }),
    'test',
    () => replays++,
  );
  assert.equal(replays, 1);
  assert.equal(foreign.widget.displayName, 'Other tenant');
  assert.equal(foreign.tenantId, other.tenantId);
  assert.equal(await owner.webchatWidget.count({ where: { id } }), 2);
  for (const bad of ['', 'nope', 5, null])
    await assert.rejects(
      createWebchatWidget(application, f.admin, f.widgetBody({ id: bad }), 'test'),
      code('VALIDATION_FAILED'),
    );

  // LINE: the secrets are not checked with LINE again on the retry
  let botCalls = 0;
  const counting = {
    box,
    client: {
      botInfo: async (token: string) => {
        botCalls++;
        return client.botInfo(token);
      },
    } as unknown as LineChatClient,
  };
  const lineId = randomUUID();
  let lineReplays = 0;
  const line = await createLineChannel(
    application,
    counting,
    f.admin,
    f.lineBody({ id: lineId }),
    'test',
    () => lineReplays++,
  );
  assert.equal(line.channel.id, lineId);
  assert.equal(botCalls, 1);
  const lineAgain = await createLineChannel(
    application,
    counting,
    f.admin,
    f.lineBody({ id: lineId }),
    'test',
    () => lineReplays++,
  );
  assert.equal(lineReplays, 1);
  assert.equal(botCalls, 1);
  assert.equal(lineAgain.channel.id, lineId);
  assert.equal(await owner.lineChannel.count({ where: { tenantId: f.tenantId } }), 1);
  await assert.rejects(
    createLineChannel(application, counting, f.supervisor, f.lineBody({ id: lineId }), 'test'),
    code('FORBIDDEN'),
  );
  // two retries at once make one channel
  const raceId = randomUUID();
  await Promise.all(
    [0, 1].map(() =>
      createLineChannel(
        application,
        counting,
        f.admin,
        f.lineBody({ id: raceId, lineChannelId: '1650000099', accessToken: tokenOf(9) }),
        'test',
      ),
    ),
  );
  assert.equal(await owner.lineChannel.count({ where: { tenantId: f.tenantId, id: raceId } }), 1);
  // the same id in another tenant is another channel
  const foreignLine = await createLineChannel(
    application,
    counting,
    other.admin,
    other.lineBody({ id: lineId }),
    'test',
  );
  assert.equal(foreignLine.channel.id, lineId);
  assert.equal(await owner.lineChannel.count({ where: { id: lineId } }), 2);
});
