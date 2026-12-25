import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { FlowAuthoring } from './flow-authoring.js';
import { FlowDataTables } from './flow-data-tables.js';
import { createChatFlowHost } from './flow-chat-wiring.js';
import { FlowError } from './flow-errors.js';
import { WebchatHub } from './webchat-hub.js';
import { WebchatService } from './webchat-service.js';
import { saveWebchatWidget } from './webchat-widget.js';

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

const authoring = new FlowAuthoring(application);
const tables = new FlowDataTables(application);

const edge = (from: string, port: string, to: string) => ({
  edgeId: `${from}-${port}`,
  source: { nodeId: from, portId: port },
  target: { nodeId: to },
});

async function rejects(work: Promise<unknown>, code: string) {
  let caught: unknown;
  await assert.rejects(work, (error: unknown) => {
    caught = error;
    return error instanceof FlowError && error.code === code;
  });
  return caught as FlowError;
}

async function fixture() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Table Co',
      slug: `table-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Chat' } });
  await owner.queue.create({
    data: { id: queueId, tenantId, teamId, name: 'Support', channels: ['WEBCHAT'] },
  });
  const adminId = randomUUID();
  await owner.user.create({
    data: {
      id: adminId,
      tenantId,
      role: 'ADMIN',
      displayName: 'Admin',
      email: `${adminId}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  const agentId = randomUUID();
  await owner.user.create({
    data: {
      id: agentId,
      tenantId,
      teamId,
      role: 'AGENT',
      displayName: 'Agent',
      email: `${agentId}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  await owner.agentStateLog.create({ data: { tenantId, userId: agentId, state: 'AVAILABLE' } });
  const supervisorId = randomUUID();
  await owner.user.create({
    data: {
      id: supervisorId,
      tenantId,
      role: 'SUPERVISOR',
      displayName: 'Supervisor',
      email: `${supervisorId}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  return {
    tenantId,
    queueId,
    admin: { tenantId, userId: adminId },
    supervisor: { tenantId, userId: supervisorId },
  };
}

const COLUMNS = [
  { key: 'hours', label: 'Opening hours', type: 'string' },
  { key: 'staffed', type: 'boolean' },
];
const ROWS = [
  ['BKK', '08:00-20:00', true],
  ['CNX', null, false],
];

/** ask the branch → lookup → found: "Open {{hours}}" → queue / notFound: "Unknown" → queue */
function lookupDoc(tableId: string, queueId: string, column = 'hours'): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'branch', type: 'string' },
      { key: 'hours', type: 'string', label: 'Hours', showToAgent: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'TEXT',
          prompt: { en: 'Branch?' },
          assign: 'branch',
          timeoutSec: 300,
          maxAttempts: 1,
        },
      },
      {
        nodeId: 'find',
        type: 'LOOKUP',
        config: {
          tableId,
          key: { var: 'branch' },
          assign: [{ column, var: 'hours' }],
        },
      },
      { nodeId: 'open', type: 'PLAY', config: { text: { en: 'Open {{vars.hours}}' } } },
      { nodeId: 'unknown', type: 'PLAY', config: { text: { en: 'Unknown' } } },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: queueId } } },
      { nodeId: 'bye', type: 'END', config: { text: { en: 'Bye' } } },
    ],
    edges: [
      edge('start', 'next', 'ask'),
      edge('ask', 'done', 'find'),
      edge('ask', 'noMatch', 'bye'),
      edge('ask', 'timeout', 'bye'),
      edge('find', 'found', 'open'),
      edge('find', 'notFound', 'unknown'),
      edge('open', 'next', 'q'),
      edge('unknown', 'next', 'q'),
      edge('q', 'failed', 'bye'),
    ],
    settings: { fallbackNodeId: 'bye' },
  } as unknown as FlowDocumentV1;
}

test('#1372 6f an Admin keeps a data table; a Supervisor reads it; another tenant sees nothing', async () => {
  const f = await fixture();
  const created = await tables.create(f.admin, {
    name: 'Branches',
    description: 'Opening hours by branch',
    columns: COLUMNS,
    rows: ROWS,
  });
  assert.equal(created.rowCount, 2);
  assert.deepEqual(created.rows, ROWS);
  await rejects(tables.create(f.supervisor, { name: 'Other', columns: [] }), 'FORBIDDEN');
  await rejects(tables.create(f.admin, { name: ' branches ', columns: [] }), 'NAME_TAKEN');
  const listed = await tables.list(f.supervisor);
  assert.equal(listed.canEdit, false);
  assert.deepEqual(
    listed.tables.map((table) => [table.name, table.rowCount]),
    [['Branches', 2]],
  );
  assert.deepEqual((await tables.detail(f.supervisor, created.id)).rows, ROWS);

  // what is refused: a key twice as a lookup compares it, a value of another type, too many columns
  const update = (body: Record<string, unknown>) =>
    tables.update(f.admin, created.id, {
      name: 'Branches',
      columns: COLUMNS,
      rows: ROWS,
      expectedRevision: 1,
      ...body,
    });
  let failure = await rejects(
    update({ rows: [...ROWS, [' bkk ', 'x', true]] }),
    'VALIDATION_FAILED',
  );
  assert.equal(failure.detail.field, 'rows.2.key');
  failure = await rejects(update({ rows: [['HKT', 8, true]] }), 'VALIDATION_FAILED');
  assert.equal(failure.detail.field, 'rows.0.hours');
  await rejects(
    update({
      columns: Array.from({ length: 11 }, (_, i) => ({ key: `c${i}`, type: 'string' })),
      rows: [],
    }),
    'VALIDATION_FAILED',
  );
  await rejects(
    update({ columns: [{ key: 'key', type: 'string' }], rows: [] }),
    'VALIDATION_FAILED',
  );
  await rejects(update({ expectedRevision: 7 }), 'REVISION_CONFLICT');
  const changed = await update({ rows: [...ROWS, ['HKT', '09:00-18:00', true]] });
  assert.equal(changed.revision, 2);
  assert.equal(changed.rowCount, 3);

  const other = await fixture();
  await rejects(tables.detail(other.admin, created.id), 'NOT_FOUND');
  assert.deepEqual((await tables.list(other.admin)).tables, []);
  await rejects(tables.remove(other.admin, created.id), 'NOT_FOUND');

  const audits = await owner.flowDataTableAuditEvent.findMany({
    where: { tenantId: f.tenantId, tableId: created.id },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    audits.map((audit) => [audit.action, (audit.after as { rowCount: number }).rowCount]),
    [
      ['CREATED', 2],
      ['UPDATED', 3],
    ],
  );
  assert.ok(!JSON.stringify(audits).includes('08:00-20:00'), 'rows are not audited');

  await tables.remove(f.admin, created.id);
  assert.deepEqual((await tables.list(f.admin)).tables, []);
});

test('#1372 6f a flow looks a table up: checked when saved, held while published, read in a chat', async () => {
  const f = await fixture();
  const table = await tables.create(f.admin, { name: 'Branches', columns: COLUMNS, rows: ROWS });
  const options = await authoring.options(f.admin);
  assert.deepEqual(options.dataTables, [{ id: table.id, name: 'Branches', columns: COLUMNS }]);

  const main = await authoring.create(f.admin, { name: 'Main', family: 'CHAT' });
  // a column the table does not have, or one of another type, keeps the flow from being published
  let saved = await authoring.saveDraft(f.admin, main.id, {
    document: lookupDoc(table.id, f.queueId, 'nope'),
  });
  assert.ok(saved.diagnostics.some((d) => d.nodeId === 'find' && d.code === 'CONFIG_INVALID'));
  saved = await authoring.saveDraft(f.admin, main.id, {
    document: lookupDoc(table.id, f.queueId, 'staffed'),
  });
  assert.ok(
    saved.diagnostics.some((d) => d.nodeId === 'find' && d.code === 'VARIABLE_TYPE_MISMATCH'),
  );
  saved = await authoring.saveDraft(f.admin, main.id, {
    document: lookupDoc(randomUUID(), f.queueId),
  });
  assert.ok(saved.diagnostics.some((d) => d.path?.startsWith('references.dataTables.')));
  await authoring.saveDraft(f.admin, main.id, { document: lookupDoc(table.id, f.queueId) });
  await authoring.publish(f.admin, main.id, {});

  // the published flow reads `hours`: it cannot be dropped or change type, and the table cannot be deleted
  const listed = await tables.list(f.admin);
  assert.deepEqual(listed.tables[0]!.usedBy, [{ id: main.id, name: 'Main' }]);
  await rejects(tables.remove(f.admin, table.id), 'IN_USE');
  const failure = await rejects(
    tables.update(f.admin, table.id, {
      name: 'Branches',
      columns: [{ key: 'staffed', type: 'boolean' }],
      rows: [['BKK', true]],
      expectedRevision: 1,
    }),
    'IN_USE',
  );
  assert.equal(failure.detail.field, 'columns.hours');
  // other columns and the rows may change
  await tables.update(f.admin, table.id, {
    name: 'Branches',
    columns: [{ key: 'hours', type: 'string' }],
    rows: [['BKK', '07:00-22:00']],
    expectedRevision: 1,
  });

  const saved2 = await saveWebchatWidget(
    application,
    f.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: f.queueId,
      allowedOrigins: ['https://shop.test/'],
      greetingTh: 'th',
      greetingEn: 'en',
      maxChatsPerAgent: 2,
      idleTimeoutSec: 600,
    },
    'test',
  );
  const widgetId = saved2.widget.id!;
  await authoring.bindEntry(f.admin, 'WEBCHAT_WIDGET', widgetId, {
    flowId: main.id,
    expectedRevision: 1,
  });
  const service = new WebchatService(application, new WebchatHub(), {
    now: () => new Date(),
    flows: createChatFlowHost(() => new Date()),
  });
  const chat = async (branch: string) => {
    const session = await service.startSession(f.tenantId, widgetId, {
      origin: 'https://shop.test',
      locale: 'en',
    });
    for (const text of ['hi', branch]) {
      await service.visitorSend(f.tenantId, session.sessionId, session.token, {
        clientMessageId: randomUUID(),
        text,
      });
      await service.settled();
    }
    return (await service.sessionState(f.tenantId, session.sessionId, session.token)).messages
      .filter((m) => m.bot)
      .map((m) => m.text);
  };
  // the chat reads the table as it is now
  assert.deepEqual(await chat(' bkk'), ['Branch?', 'Open 07:00-22:00']);
  assert.deepEqual(await chat('cnx'), ['Branch?', 'Unknown']);
});

test('#1372 6f limits a table by size, keeps labels plain, and audits a change of values alone', async () => {
  const f = await fixture();
  const table = await tables.create(f.admin, { name: 'Big', columns: COLUMNS, rows: ROWS });
  const failure = await rejects(
    tables.update(f.admin, table.id, {
      name: 'Big',
      columns: Array.from({ length: 10 }, (_, i) => ({ key: `c${i}`, type: 'string' })),
      rows: Array.from({ length: 1000 }, (_, r) => [
        `k${r}`,
        ...Array.from({ length: 10 }, () => '\u0e01'.repeat(200)),
      ]),
      expectedRevision: 1,
    }),
    'VALIDATION_FAILED',
  );
  assert.equal(failure.detail.field, 'rows.size');
  const label = await rejects(
    tables.create(f.admin, {
      name: 'Bell',
      columns: [{ key: 'a', label: 'x\u0007', type: 'string' }],
    }),
    'VALIDATION_FAILED',
  );
  assert.equal(label.detail.field, 'columns.0.label');
  // the same number of rows with other values still shows as a change
  await tables.update(f.admin, table.id, {
    name: 'Big',
    columns: COLUMNS,
    rows: [ROWS[0], ['CNX', '10:00-16:00', true]],
    expectedRevision: 1,
  });
  const [updated] = await owner.flowDataTableAuditEvent.findMany({
    where: { tenantId: f.tenantId, tableId: table.id, action: 'UPDATED' },
  });
  assert.notDeepEqual(updated!.before, updated!.after);
  assert.ok(!JSON.stringify(updated).includes('10:00-16:00'));
});

test('#1372 6f a table a chat still in a flow may look up is not deleted', async () => {
  const f = await fixture();
  const table = await tables.create(f.admin, { name: 'Branches', columns: COLUMNS, rows: ROWS });
  const main = await authoring.create(f.admin, { name: 'Main', family: 'CHAT' });
  await authoring.saveDraft(f.admin, main.id, { document: lookupDoc(table.id, f.queueId) });
  await authoring.publish(f.admin, main.id, {});
  const saved = await saveWebchatWidget(
    application,
    f.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: f.queueId,
      allowedOrigins: ['https://shop.test/'],
      greetingTh: 'th',
      greetingEn: 'en',
      maxChatsPerAgent: 2,
      idleTimeoutSec: 600,
    },
    'test',
  );
  await authoring.bindEntry(f.admin, 'WEBCHAT_WIDGET', saved.widget.id!, {
    flowId: main.id,
    expectedRevision: 1,
  });
  const service = new WebchatService(application, new WebchatHub(), {
    now: () => new Date(),
    flows: createChatFlowHost(() => new Date()),
  });
  const session = await service.startSession(f.tenantId, saved.widget.id!, {
    origin: 'https://shop.test',
    locale: 'en',
  });
  await service.visitorSend(f.tenantId, session.sessionId, session.token, {
    clientMessageId: randomUUID(),
    text: 'hi',
  });
  await service.settled();
  // the flow no longer looks it up, but the chat asked for a branch still runs the version that does
  const plain = lookupDoc(table.id, f.queueId) as unknown as {
    nodes: { nodeId: string }[];
    edges: { source: { nodeId: string; portId: string }; target: { nodeId: string } }[];
  };
  plain.nodes = plain.nodes.filter((node) => node.nodeId !== 'find');
  plain.edges = plain.edges
    .filter((edge) => edge.source.nodeId !== 'find')
    .map((edge) =>
      edge.target.nodeId === 'find' ? { ...edge, target: { nodeId: 'open' } } : edge,
    );
  const published = (await authoring.detail(f.admin, main.id)).versions.find(
    (version) => version.status === 'PUBLISHED',
  )!;
  await authoring.createDraft(f.admin, main.id, { fromVersionId: published.id });
  await authoring.saveDraft(f.admin, main.id, { document: plain as unknown as FlowDocumentV1 });
  await authoring.publish(f.admin, main.id, {});
  assert.deepEqual((await tables.list(f.admin)).tables[0]!.usedBy, []);
  await rejects(tables.remove(f.admin, table.id), 'IN_USE');
});
