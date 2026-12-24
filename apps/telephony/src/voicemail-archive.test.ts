import assert from 'node:assert/strict';
import { mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VoicemailFiles } from './voicemail-archive.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const id = '33333333-3333-4333-8333-333333333333';

/** a database of one tenant whose rows the test holds; transactions run the callback on it */
type Row = { id: string; state: string; storageKey: string; telephonyPath: string; endedAt: Date };

/** a mono 8 kHz 16-bit PCM WAV of the given seconds */
function wav(seconds: number): Buffer {
  const data = 16_000 * seconds;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data, 4);
  header.write('WAVE', 8, 'ascii');
  header.writeUInt32LE(16_000, 28);
  return Buffer.concat([header, Buffer.alloc(data)]);
}

const settled = () => new Date(Date.now() - 11_000);

function database(rows: Row[]) {
  const updates: { id: string; data: Record<string, unknown> }[] = [];
  const tx = {
    $executeRaw: async () => 0,
    $executeRawUnsafe: async () => 0,
    voiceVoicemail: {
      findMany: async () => rows.filter((row) => !updates.some((u) => u.id === row.id)),
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        updates.push({ id: where.id, data });
        return { count: 1 };
      },
    },
  };
  return {
    updates,
    client: {
      tenant: { findMany: async () => [{ id: tenantId }] },
      $transaction: async (work: (client: unknown) => Promise<unknown>) => work(tx),
    } as never,
  };
}

test('#1372 6c the file of a message is made in its tenant directory, uploaded once, then removed', async () => {
  const host = await mkdtemp(join(tmpdir(), 'vm-'));
  const archived: unknown[] = [];
  const row = {
    id,
    state: 'KEPT',
    storageKey: `voicemails/${tenantId}/${id}.wav`,
    telephonyPath: `${tenantId}/voicemails/${id}.wav`,
    endedAt: settled(),
  };
  const db = database([row]);
  const files = new VoicemailFiles({
    database: db.client,
    archive: { archive: async (input) => void archived.push(input) },
    telephonyDirectory: '/var/lib/freeswitch/recordings',
    hostDirectory: host,
    log: () => undefined,
  });
  assert.equal(
    await files.file(tenantId, id),
    `/var/lib/freeswitch/recordings/${tenantId}/voicemails/${id}.wav`,
  );
  assert.ok((await stat(join(host, tenantId, 'voicemails'))).isDirectory());
  await assert.rejects(files.file(tenantId, '../../etc'), /INVALID_ID/);
  await writeFile(join(host, row.telephonyPath), wav(3));

  assert.deepEqual(await files.upload('fs-1'), [id]);
  assert.deepEqual(archived, [
    {
      tenantId,
      storageKey: row.storageKey,
      telephonyPath: `/var/lib/freeswitch/recordings/${row.telephonyPath}`,
    },
  ]);
  assert.ok(db.updates[0]?.data.archivedAt instanceof Date);
  assert.equal(db.updates[0]?.data.durationSec, 3, 'the length comes from the file');
  assert.deepEqual(await readdir(join(host, tenantId, 'voicemails')), [], 'the file is gone');
  assert.deepEqual(await files.upload('fs-1'), [], 'nothing is uploaded twice');
});

test('#1372 6c a file that never appeared is given up after a while, not retried for ever', async () => {
  const host = await mkdtemp(join(tmpdir(), 'vm-'));
  const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const fresh = {
    id,
    state: 'KEPT',
    storageKey: 'k',
    telephonyPath: `${tenantId}/voicemails/${id}.wav`,
    endedAt: settled(),
  };
  let db = database([fresh]);
  const make = (client: never) =>
    new VoicemailFiles({
      database: client,
      archive: {
        archive: async () => {
          throw missing;
        },
      },
      telephonyDirectory: '/rec',
      hostDirectory: host,
      log: () => undefined,
    });
  assert.deepEqual(await make(db.client).upload('fs-1'), []);
  assert.deepEqual(db.updates, [], 'FreeSWITCH may still be writing it');
  db = database([{ ...fresh, endedAt: new Date(Date.now() - 11 * 60_000) }]);
  await make(db.client).upload('fs-1');
  assert.ok(db.updates[0]?.data.deletedAt instanceof Date);
});

test('#1372 6c the file of a message discarded after recording is removed and the row marked gone', async () => {
  const host = await mkdtemp(join(tmpdir(), 'vm-'));
  const archived: unknown[] = [];
  const row = {
    id,
    state: 'DISCARDED',
    storageKey: `voicemails/${tenantId}/${id}.wav`,
    telephonyPath: `${tenantId}/voicemails/${id}.wav`,
    endedAt: settled(),
  };
  const db = database([row]);
  const files = new VoicemailFiles({
    database: db.client,
    archive: { archive: async (input) => void archived.push(input) },
    telephonyDirectory: '/rec',
    hostDirectory: host,
    log: () => undefined,
  });
  await files.file(tenantId, id);
  await writeFile(join(host, row.telephonyPath), wav(1));
  assert.deepEqual(await files.upload('fs-1'), []);
  assert.deepEqual(archived, [], 'a discarded message is never uploaded');
  assert.deepEqual(await readdir(join(host, tenantId, 'voicemails')), []);
  assert.ok(db.updates[0]?.data.deletedAt instanceof Date);
});

test('#1372 6c only a message that ended a while ago is looked at, so FreeSWITCH has closed its file', async () => {
  let where: Record<string, unknown> | undefined;
  const now = new Date('2026-12-24T10:00:00Z');
  const files = new VoicemailFiles({
    database: {
      tenant: { findMany: async () => [{ id: tenantId }] },
      $transaction: async (work: (client: unknown) => Promise<unknown>) =>
        work({
          $executeRaw: async () => 0,
          $executeRawUnsafe: async () => 0,
          voiceVoicemail: {
            findMany: async (query: { where: Record<string, unknown> }) => {
              where = query.where;
              return [];
            },
          },
        }),
    } as never,
    archive: { archive: async () => undefined },
    telephonyDirectory: '/rec',
    hostDirectory: '/tmp',
    now: () => now,
    log: () => undefined,
  });
  await files.upload('fs-1');
  assert.deepEqual(where?.endedAt, { lt: new Date('2026-12-24T09:59:50Z') });
});
