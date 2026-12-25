/**
 * #1248: the tenant's library of voice prompt files (ADR-042 §11, `prompt_assets`).
 *
 * - An Admin uploads, renames and deletes; a Supervisor lists and listens. The role is read from the
 *   database on every call, and every change writes an audit event in the same transaction.
 * - The audio of a file never changes: a correction is a new file, chosen in the flow and published, so a
 *   call in progress never hears half of each.
 * - A file that a published flow, or a version a call is still in, plays cannot be deleted.
 * - The object is stored before the row and removed after it: a failure in between can leave an unused
 *   object, never a row without its audio.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { FLOW_LANGUAGES, type FlowLanguage } from '@d-contact/flow-engine';
import type { FlowActor } from './flow-authoring.js';
import { FlowError, flowUuid } from './flow-errors.js';
import { PROMPT_LIMITS, readPromptAudio } from './prompt-audio.js';
import { promptObjectKey, type PromptStorage } from './prompt-storage.js';

type Tx = Prisma.TransactionClient;

export interface VoicePromptView {
  id: string;
  name: string;
  language: FlowLanguage;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  /** flows whose published version plays this file */
  usedBy: { id: string; name: string }[];
}

interface PromptRow {
  id: string;
  name: string;
  language: string;
  durationMs: number;
  sizeBytes: number;
  sha256: string;
  createdAt: Date;
  updatedAt: Date;
}

async function role(tx: Tx, actor: FlowActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new FlowError('FORBIDDEN');
  return user.role;
}

async function admin(tx: Tx, actor: FlowActor): Promise<void> {
  if ((await role(tx, actor)) !== 'ADMIN') throw new FlowError('FORBIDDEN');
}

function nameOf(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 80) throw new FlowError('VALIDATION_FAILED', { field: 'name' });
  return name;
}

function languageOf(value: unknown): FlowLanguage {
  if (!(FLOW_LANGUAGES as readonly unknown[]).includes(value))
    throw new FlowError('VALIDATION_FAILED', { field: 'language' });
  return value as FlowLanguage;
}

async function usage(tx: Tx, tenantId: string) {
  const rows = await tx.$queryRaw<{ asset_id: string; id: string; name: string }[]>(Prisma.sql`
    SELECT ref.value AS asset_id, f.id, f.name
    FROM flows f
    JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.id = f.published_version_id
    CROSS JOIN LATERAL jsonb_array_elements_text(v.compiled -> 'references' -> 'promptAssetIds') ref
    WHERE f.tenant_id = ${tenantId}::uuid
    ORDER BY f.name, f.id`);
  const used = new Map<string, { id: string; name: string }[]>();
  for (const row of rows)
    used.set(row.asset_id, [...(used.get(row.asset_id) ?? []), { id: row.id, name: row.name }]);
  return used;
}

/** Whether a call still in a flow runs a version that plays the file, or a call in a queue may still play it. */
async function playingNow(tx: Tx, tenantId: string, assetId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`
    SELECT 1 FROM flow_runs r
    JOIN flow_versions v ON v.tenant_id = r.tenant_id AND (
      v.id = r.flow_version_id
      -- #1372 6e a subflow version the call pinned when it started plays on even after a newer one is published
      OR v.id::text IN (SELECT value FROM jsonb_each_text(COALESCE(r.state -> 'pins', '{}'::jsonb)))
    )
    WHERE r.tenant_id = ${tenantId}::uuid AND r.ended_at IS NULL
      AND v.compiled -> 'references' -> 'promptAssetIds' ? ${assetId}
    UNION ALL
    SELECT 1 FROM voice_managed_calls c
    JOIN interactions i ON i.tenant_id = c.tenant_id AND i.id = c.interaction_id
    WHERE c.tenant_id = ${tenantId}::uuid AND c.flow_phase = 'QUEUED' AND i.state IN ('QUEUED', 'ASSIGNED')
      AND (c.queue_audio -> 'waiting' ? ${assetId} OR c.queue_audio -> 'timeout' ? ${assetId})
    LIMIT 1`);
  return rows.length > 0;
}

const view = (row: PromptRow, usedBy: VoicePromptView['usedBy'] = []): VoicePromptView => ({
  id: row.id,
  name: row.name,
  language: row.language as FlowLanguage,
  durationMs: row.durationMs,
  sizeBytes: row.sizeBytes,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  usedBy,
});

async function audit(
  tx: Tx,
  actor: FlowActor,
  action: 'UPLOADED' | 'RENAMED' | 'DELETED',
  id: string,
  before: Prisma.InputJsonObject | null,
  after: Prisma.InputJsonObject | null,
) {
  await tx.promptAssetAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action,
      promptAssetId: id,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      correlationId: randomUUID(),
    },
  });
}

async function lockPrompt(tx: Tx, tenantId: string, id: string): Promise<PromptRow> {
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM prompt_assets WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`);
  const row = await tx.promptAsset.findFirst({ where: { tenantId, id } });
  if (!row) throw new FlowError('NOT_FOUND');
  return row;
}

export class VoicePrompts {
  constructor(
    private readonly database: PrismaClient,
    private readonly storage: PromptStorage,
    private readonly log: (message: string, error: unknown) => void = (message, error) =>
      console.error(`[api] ${message}`, error),
  ) {}

  private async tenant<T>(actor: FlowActor, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await withTenantDatabaseTransaction(this.database, actor.tenantId, work);
    } catch (error) {
      // the only unique key a caller can hit is the name within a language
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }

  async list(actor: FlowActor) {
    return this.tenant(actor, async (tx) => {
      const current = await role(tx, actor);
      const rows = await tx.promptAsset.findMany({
        where: { tenantId: actor.tenantId },
        orderBy: [{ name: 'asc' }, { language: 'desc' }, { id: 'asc' }],
      });
      const used = await usage(tx, actor.tenantId);
      return {
        canEdit: current === 'ADMIN',
        limits: { files: PROMPT_LIMITS.files, maxSeconds: PROMPT_LIMITS.maxMs / 1000 },
        prompts: rows.map((row) => view(row, used.get(row.id))),
      };
    });
  }

  /** Refuses the upload before anything is stored; checked again when the row is written. */
  private async assertCanUpload(actor: FlowActor): Promise<void> {
    await this.tenant(actor, async (tx) => {
      await admin(tx, actor);
      await this.assertRoom(tx, actor.tenantId);
    });
  }

  private async assertRoom(tx: Tx, tenantId: string): Promise<void> {
    if ((await tx.promptAsset.count({ where: { tenantId } })) >= PROMPT_LIMITS.files)
      throw new FlowError('LIMIT_REACHED');
  }

  async upload(
    actor: FlowActor,
    input: { name: unknown; language: unknown },
    file: Buffer,
  ): Promise<VoicePromptView> {
    const name = nameOf(input.name);
    const language = languageOf(input.language);
    const audio = readPromptAudio(file);
    if (!audio.ok) throw new FlowError(audio.reason, { field: 'file' });
    await this.assertCanUpload(actor);
    const id = randomUUID();
    const key = promptObjectKey(actor.tenantId, id);
    try {
      await this.storage.put(key, audio.wav);
    } catch (error) {
      this.log('prompt file could not be stored', error);
      throw new FlowError('STORAGE_UNAVAILABLE');
    }
    try {
      return await this.tenant(actor, async (tx) => {
        // one upload at a time per tenant, so two cannot both take the last place
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:prompt-assets:${actor.tenantId}`}, 0))`;
        await admin(tx, actor);
        await this.assertRoom(tx, actor.tenantId);
        const row = await tx.promptAsset.create({
          data: {
            tenantId: actor.tenantId,
            id,
            name,
            language,
            durationMs: audio.durationMs,
            sizeBytes: audio.wav.length,
            sha256: createHash('sha256').update(audio.wav).digest('hex'),
            createdByUserId: actor.userId,
            updatedByUserId: actor.userId,
          },
        });
        await audit(tx, actor, 'UPLOADED', id, null, {
          name,
          language,
          durationMs: audio.durationMs,
          sha256: row.sha256,
        });
        return view(row);
      });
    } catch (error) {
      // a FlowError means the row was not written; after a lost connection it may have been, so the object stays
      if (error instanceof FlowError) await this.discard(key);
      throw error;
    }
  }

  /** The audio, for listening in the Console. */
  async content(actor: FlowActor, value: string): Promise<Uint8Array> {
    const id = flowUuid(value);
    const row = await this.tenant(actor, async (tx) => {
      await role(tx, actor);
      return tx.promptAsset.findFirst({
        where: { tenantId: actor.tenantId, id },
        select: { sha256: true },
      });
    });
    if (!row) throw new FlowError('NOT_FOUND');
    let bytes: Uint8Array;
    try {
      bytes = await this.storage.get(promptObjectKey(actor.tenantId, id));
    } catch (error) {
      this.log('prompt file could not be read', error);
      throw new FlowError('STORAGE_UNAVAILABLE');
    }
    if (createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
      this.log('prompt file does not match its record', id);
      throw new FlowError('STORAGE_UNAVAILABLE');
    }
    return bytes;
  }

  async rename(actor: FlowActor, value: string, body: unknown): Promise<VoicePromptView> {
    const id = flowUuid(value);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const name = nameOf(input.name);
    return this.tenant(actor, async (tx) => {
      await admin(tx, actor);
      const before = await lockPrompt(tx, actor.tenantId, id);
      if (input.expectedUpdatedAt !== before.updatedAt.toISOString())
        throw new FlowError('REVISION_CONFLICT');
      const row = await tx.promptAsset.update({
        where: { tenantId_id: { tenantId: actor.tenantId, id } },
        data: { name, updatedByUserId: actor.userId, updatedAt: new Date() },
      });
      await audit(tx, actor, 'RENAMED', id, { name: before.name }, { name });
      return view(row, (await usage(tx, actor.tenantId)).get(id));
    });
  }

  async remove(actor: FlowActor, value: string): Promise<{ id: string }> {
    const id = flowUuid(value);
    await this.tenant(actor, async (tx) => {
      await admin(tx, actor);
      // a flow being published holds its files FOR SHARE: this waits, then sees the published version
      const row = await lockPrompt(tx, actor.tenantId, id);
      if ((await usage(tx, actor.tenantId)).has(id) || (await playingNow(tx, actor.tenantId, id)))
        throw new FlowError('IN_USE');
      await tx.promptAsset.delete({ where: { tenantId_id: { tenantId: actor.tenantId, id } } });
      await audit(tx, actor, 'DELETED', id, { name: row.name, language: row.language }, null);
    });
    await this.discard(promptObjectKey(actor.tenantId, id));
    return { id };
  }

  private async discard(key: string): Promise<void> {
    try {
      await this.storage.remove(key);
    } catch (error) {
      this.log(`prompt object ${key} was left behind`, error);
    }
  }
}
