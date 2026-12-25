import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { FlowAuthoring, diagnose } from './flow-authoring.js';
import { FlowError } from './flow-errors.js';
import { PROMPT_LIMITS, promptWav } from './prompt-audio.js';
import { promptObjectKey, type PromptStorage } from './prompt-storage.js';
import { VoicePrompts } from './voice-prompts.js';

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

class MemoryStorage implements PromptStorage {
  readonly files = new Map<string, Uint8Array>();
  down = false;
  private check() {
    if (this.down) throw new Error('storage is down');
  }
  async put(key: string, body: Uint8Array) {
    this.check();
    this.files.set(key, body);
  }
  async get(key: string) {
    this.check();
    const file = this.files.get(key);
    if (!file) throw new Error('NoSuchKey');
    return file;
  }
  async remove(key: string) {
    this.check();
    this.files.delete(key);
  }
}

const storage = new MemoryStorage();
const prompts = new VoicePrompts(application, storage, () => undefined);
const flows = new FlowAuthoring(application);
const WAV = promptWav(Buffer.alloc(32_000, 3));

async function user(tenantId: string, role: 'AGENT' | 'SUPERVISOR' | 'ADMIN') {
  const id = randomUUID();
  await owner.user.create({
    data: {
      id,
      tenantId,
      role,
      displayName: role,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  return { tenantId, userId: id };
}

async function fixture() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Prompt Co',
      slug: `prompts-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  return {
    tenantId,
    admin: await user(tenantId, 'ADMIN'),
    supervisor: await user(tenantId, 'SUPERVISOR'),
    agent: await user(tenantId, 'AGENT'),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const add = (f: Fixture, name: string, language = 'th') =>
  prompts.upload(f.admin, { name, language }, WAV);

async function rejects(work: Promise<unknown>, code: string, field?: string) {
  await assert.rejects(
    work,
    (error: unknown) =>
      error instanceof FlowError &&
      error.code === code &&
      (field === undefined || error.detail.field === field),
  );
}

const voiceDocument = (assetId: string) => ({
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'VOICE',
  variables: [],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [{ nodeId: 'bye', type: 'END', config: { audio: { th: [assetId] } } }],
  edges: [{ edgeId: 'e', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'bye' } }],
  settings: { fallbackNodeId: 'bye' },
});

/** A published voice flow, written directly: the authoring API creates chat flows only for now. */
async function publishedFlow(f: Fixture, assetId: string, name = 'Main line') {
  const compiled = await withTenantDatabaseTransaction(application, f.tenantId, (tx) =>
    diagnose(tx, f.tenantId, voiceDocument(assetId)),
  );
  assert.ok(compiled.compiled, JSON.stringify(compiled.diagnostics));
  const by = { createdByUserId: f.admin.userId, updatedByUserId: f.admin.userId };
  const flow = await owner.flow.create({
    data: { tenantId: f.tenantId, name, family: 'VOICE', ...by },
  });
  const version = await owner.flowVersion.create({
    data: {
      tenantId: f.tenantId,
      flowId: flow.id,
      version: 1,
      status: 'PUBLISHED',
      document: voiceDocument(assetId),
      compiled: compiled.compiled as object,
      compilerVersion: 1,
      publishedAt: new Date(),
      publishedByUserId: f.admin.userId,
      ...by,
    },
  });
  await owner.flow.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: flow.id } },
    data: { publishedVersionId: version.id },
  });
  return { flow, version };
}

test('an admin uploads, renames and deletes; a supervisor listens; an agent sees nothing', async () => {
  const f = await fixture();
  const greeting = await add(f, '  Greeting ');
  assert.equal(greeting.name, 'Greeting');
  assert.equal(greeting.durationMs, 2000);
  const list = await prompts.list(f.supervisor);
  assert.equal(list.canEdit, false);
  assert.deepEqual(
    list.prompts.map((prompt) => prompt.id),
    [greeting.id],
  );
  assert.deepEqual(Buffer.from(await prompts.content(f.supervisor, greeting.id)), WAV);

  const renamed = await prompts.rename(f.admin, greeting.id, {
    name: 'Welcome',
    expectedUpdatedAt: greeting.updatedAt,
  });
  assert.equal(renamed.name, 'Welcome');
  await rejects(
    prompts.rename(f.admin, greeting.id, { name: 'Late', expectedUpdatedAt: greeting.updatedAt }),
    'REVISION_CONFLICT',
  );

  await rejects(prompts.upload(f.supervisor, { name: 'No', language: 'th' }, WAV), 'FORBIDDEN');
  await rejects(prompts.rename(f.supervisor, greeting.id, { name: 'No' }), 'FORBIDDEN');
  await rejects(prompts.remove(f.supervisor, greeting.id), 'FORBIDDEN');
  await rejects(prompts.list(f.agent), 'FORBIDDEN');
  await rejects(prompts.content(f.agent, greeting.id), 'FORBIDDEN');

  await prompts.remove(f.admin, greeting.id);
  assert.equal(storage.files.has(promptObjectKey(f.tenantId, greeting.id)), false);
  const audit = await owner.promptAssetAuditEvent.findMany({ where: { tenantId: f.tenantId } });
  assert.deepEqual(audit.map((event) => event.action).sort(), ['DELETED', 'RENAMED', 'UPLOADED']);
});

test('a name is unique within a language, and a refused upload leaves no file behind', async () => {
  const f = await fixture();
  await add(f, 'Menu');
  await add(f, 'Menu', 'en');
  const before = storage.files.size;
  await rejects(add(f, 'menu'), 'NAME_TAKEN', 'name');
  assert.equal(storage.files.size, before);
  await rejects(add(f, ''), 'VALIDATION_FAILED', 'name');
  await rejects(add(f, 'x', 'fr'), 'VALIDATION_FAILED', 'language');
  await rejects(
    prompts.upload(f.admin, { name: 'x', language: 'th' }, Buffer.from('not audio')),
    'AUDIO_INVALID',
    'file',
  );
  assert.equal(storage.files.size, before);
});

test('another tenant cannot list, hear, change, delete or publish the file', async () => {
  const [mine, other] = [await fixture(), await fixture()];
  const file = await add(mine, 'Private');
  assert.deepEqual((await prompts.list(other.admin)).prompts, []);
  await rejects(prompts.content(other.admin, file.id), 'NOT_FOUND');
  await rejects(prompts.rename(other.admin, file.id, { name: 'Mine now' }), 'NOT_FOUND');
  await rejects(prompts.remove(other.admin, file.id), 'NOT_FOUND');
  const { diagnostics, compiled } = await withTenantDatabaseTransaction(
    application,
    other.tenantId,
    (tx) => diagnose(tx, other.tenantId, voiceDocument(file.id), true),
  );
  assert.equal(compiled, null);
  assert.deepEqual(
    diagnostics.map((d) => d.path),
    [`references.prompts.${file.id}`],
  );
  await assert.rejects(
    withTenantDatabaseTransaction(application, other.tenantId, (tx) =>
      tx.promptAsset.create({
        data: {
          tenantId: mine.tenantId,
          name: 'Planted',
          language: 'th',
          durationMs: 1,
          sizeBytes: 1,
          sha256: '0'.repeat(64),
          createdByUserId: other.admin.userId,
          updatedByUserId: other.admin.userId,
        },
      }),
    ),
  );
});

test('a file a published flow or a call in progress plays cannot be deleted', async () => {
  const f = await fixture();
  const file = await add(f, 'Goodbye');
  const { flow, version } = await publishedFlow(f, file.id);
  assert.deepEqual((await prompts.list(f.admin)).prompts[0]!.usedBy, [
    { id: flow.id, name: 'Main line' },
  ]);
  await rejects(prompts.remove(f.admin, file.id), 'IN_USE');

  // the flow moved on, but a call is still in the version that plays the file
  await owner.flow.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: flow.id } },
    data: { publishedVersionId: null },
  });
  const team = await owner.team.create({ data: { tenantId: f.tenantId, name: 'Team' } });
  const queue = await owner.queue.create({
    data: { tenantId: f.tenantId, name: 'Queue', teamId: team.id },
  });
  const interaction = await owner.interaction.create({
    data: {
      tenantId: f.tenantId,
      queueId: queue.id,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'QUEUED',
    },
  });
  const run = await owner.flowRun.create({
    data: {
      tenantId: f.tenantId,
      interactionId: interaction.id,
      flowId: flow.id,
      flowVersionId: version.id,
      entryKind: 'WEBCHAT_WIDGET',
      entryId: randomUUID(),
      status: 'WAITING',
      state: {},
    },
  });
  await rejects(prompts.remove(f.admin, file.id), 'IN_USE');
  // #1372 6e the call runs another flow, but pinned a version that plays the file as one of its subflows
  const other = await publishedFlow(f, (await add(f, 'Other')).id, 'Other line');
  await owner.flowRun.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: run.id } },
    data: {
      flowId: other.flow.id,
      flowVersionId: other.version.id,
      state: { pins: { [flow.id]: version.id } },
    },
  });
  await rejects(prompts.remove(f.admin, file.id), 'IN_USE');
  await owner.flowRun.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: run.id } },
    data: { status: 'ENDED', endedAt: new Date() },
  });
  // the flow is over, but the call waits in a queue that still has to play the file
  const phase = (audio: object) =>
    owner.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role=replica`;
      await tx.$executeRaw`DELETE FROM voice_managed_calls WHERE interaction_id=${interaction.id}::uuid`;
      await tx.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,call_uuid,telephony_node_id,
          first_queue_entered_at,preanswer_deadline,flow_phase,queue_audio)
        VALUES(${f.tenantId}::uuid,${interaction.id}::uuid,${randomUUID()},'fs-test',now(),
          now()+interval '10 minutes','QUEUED',${JSON.stringify(audio)}::jsonb)`;
    });
  await phase({ waiting: [], timeout: [file.id] });
  await rejects(prompts.remove(f.admin, file.id), 'IN_USE');
  await phase({ waiting: [randomUUID()], timeout: [] });
  await prompts.remove(f.admin, file.id);
});

test('a delete waits for a flow that is being published with the file, then is refused', async () => {
  const f = await fixture();
  const file = await add(f, 'Race');
  const { flow, version } = await publishedFlow(f, file.id);
  const point = (id: string | null) => ({
    where: { tenantId_id: { tenantId: f.tenantId, id: flow.id } },
    data: { publishedVersionId: id },
  });
  await owner.flow.update(point(null));
  let removal: Promise<unknown> | undefined;
  await withTenantDatabaseTransaction(application, f.tenantId, async (tx) => {
    await diagnose(tx, f.tenantId, voiceDocument(file.id), true);
    removal = prompts.remove(f.admin, file.id);
    removal.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await tx.flow.update(point(version.id));
  });
  await rejects(removal!, 'IN_USE');
});

test('storage failures are reported and change nothing', async () => {
  const f = await fixture();
  const file = await add(f, 'Kept');
  storage.down = true;
  try {
    await rejects(add(f, 'Lost'), 'STORAGE_UNAVAILABLE');
    await rejects(prompts.content(f.admin, file.id), 'STORAGE_UNAVAILABLE');
  } finally {
    storage.down = false;
  }
  assert.equal((await prompts.list(f.admin)).prompts.length, 1);
  storage.files.set(promptObjectKey(f.tenantId, file.id), promptWav(Buffer.alloc(32_000, 9)));
  await rejects(prompts.content(f.admin, file.id), 'STORAGE_UNAVAILABLE');
});

test('keeps the audio when the outcome of the commit is unknown', async () => {
  const f = await fixture();
  // the row is committed, then the connection is lost before the API hears about it
  const losing = new Proxy(application, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (property !== '$transaction') return value;
      return async (...args: unknown[]) => {
        const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (result && typeof result === 'object' && 'durationMs' in result)
          throw new Error('connection lost');
        return result;
      };
    },
  });
  const flaky = new VoicePrompts(losing, storage, () => undefined);
  await assert.rejects(
    flaky.upload(f.admin, { name: 'Kept', language: 'th' }, WAV),
    /connection lost/,
  );
  const [row] = (await prompts.list(f.admin)).prompts;
  assert.deepEqual(Buffer.from(await prompts.content(f.admin, row!.id)), WAV);
});

test('the last place goes to one of two uploads at the same time', async () => {
  const f = await fixture();
  await owner.promptAsset.createMany({
    data: Array.from({ length: PROMPT_LIMITS.files - 1 }, (_, index) => ({
      tenantId: f.tenantId,
      name: `File ${index}`,
      language: 'th',
      durationMs: 1000,
      sizeBytes: 100,
      sha256: '0'.repeat(64),
      createdByUserId: f.admin.userId,
      updatedByUserId: f.admin.userId,
    })),
  });
  const results = await Promise.allSettled([add(f, 'One'), add(f, 'Two')]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  await rejects(add(f, 'Three'), 'LIMIT_REACHED');
  assert.equal((await flows.list(f.admin)).canEdit, true);
});
