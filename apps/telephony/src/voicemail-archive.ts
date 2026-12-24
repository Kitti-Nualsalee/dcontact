/**
 * #1372 6c messages callers left in a voice flow: where FreeSWITCH writes them, and their upload to object storage.
 * A kept message (voice_voicemails.state = KEPT) of this node is uploaded, then its file is removed: a message is
 * personal data and stays on the shared volume no longer than needed.
 */
import { mkdir, chmod, unlink } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';

export interface VoicemailObjectArchive {
  archive(input: { tenantId: string; storageKey: string; telephonyPath: string }): Promise<void>;
}

/** A file that never appeared (the call dropped before FreeSWITCH wrote it) is given up after this long. */
const MISSING_FILE_GRACE_MS = 10 * 60_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class VoicemailFiles {
  private running = false;

  constructor(
    private readonly options: {
      database: PrismaClient;
      archive: VoicemailObjectArchive;
      /** the recordings directory as FreeSWITCH sees it */
      telephonyDirectory: string;
      /** the same directory as Telephony sees it */
      hostDirectory: string;
      now?: () => Date;
      log(message: string, error?: unknown): void;
    },
  ) {}

  /** The path FreeSWITCH writes the message to; its directory is made first. */
  async file(tenantId: string, voicemailId: string): Promise<string> {
    if (!uuid.test(tenantId) || !uuid.test(voicemailId)) throw new Error('VOICEMAIL_INVALID_ID');
    const relativePath = `${tenantId}/voicemails/${voicemailId}.wav`;
    const directory = dirname(this.hostPath(tenantId, relativePath));
    await mkdir(directory, { recursive: true });
    // FreeSWITCH runs as a different UID inside the dev Compose container
    await chmod(directory, 0o777);
    return resolve(this.options.telephonyDirectory, relativePath);
  }

  /** Uploads the kept messages of this node; returns the ids uploaded. */
  async upload(telephonyNodeId: string): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    try {
      return await this.uploadOnce(telephonyNodeId);
    } finally {
      this.running = false;
    }
  }

  private async uploadOnce(telephonyNodeId: string): Promise<string[]> {
    const { database } = this.options;
    const tenants = await database.tenant.findMany({ select: { id: true } });
    const uploaded: string[] = [];
    for (const { id: tenantId } of tenants) {
      const pending = await withTenantDatabaseTransaction(database, tenantId, (tx) =>
        tx.voiceVoicemail.findMany({
          where: { tenantId, telephonyNodeId, state: 'KEPT', archivedAt: null, deletedAt: null },
          select: { id: true, storageKey: true, telephonyPath: true, endedAt: true },
          orderBy: { endedAt: 'asc' },
          take: 20,
        }),
      ).catch((error: unknown) => {
        this.options.log('voicemail upload skipped a tenant', error);
        return [];
      });
      for (const voicemail of pending) {
        try {
          await this.options.archive.archive({
            tenantId,
            storageKey: voicemail.storageKey,
            telephonyPath: resolve(this.options.telephonyDirectory, voicemail.telephonyPath),
          });
          await withTenantDatabaseTransaction(database, tenantId, (tx) =>
            tx.voiceVoicemail.updateMany({
              where: { tenantId, id: voicemail.id, archivedAt: null },
              data: { archivedAt: this.now() },
            }),
          );
          uploaded.push(voicemail.id);
          await unlink(this.hostPath(tenantId, voicemail.telephonyPath)).catch(() => undefined);
        } catch (error) {
          await this.failed(tenantId, voicemail, error);
        }
      }
    }
    return uploaded;
  }

  /** A file still missing after the grace period will never come: the message is marked gone, not retried. */
  private async failed(
    tenantId: string,
    voicemail: { id: string; endedAt: Date | null },
    error: unknown,
  ): Promise<void> {
    const missing = (error as { code?: string } | null)?.code === 'ENOENT';
    const old =
      voicemail.endedAt !== null &&
      this.now().getTime() - voicemail.endedAt.getTime() > MISSING_FILE_GRACE_MS;
    if (missing && old) {
      await withTenantDatabaseTransaction(this.options.database, tenantId, (tx) =>
        tx.voiceVoicemail.updateMany({
          where: { tenantId, id: voicemail.id, archivedAt: null },
          data: { deletedAt: this.now() },
        }),
      ).catch(() => undefined);
      this.options.log(`voicemail ${voicemail.id} has no file; marked gone`);
      return;
    }
    if (!missing) this.options.log(`voicemail ${voicemail.id} upload failed`, error);
  }

  private hostPath(tenantId: string, relativePath: string): string {
    const tenantRoot = resolve(this.options.hostDirectory, tenantId);
    const path = resolve(this.options.hostDirectory, relativePath);
    if (!path.startsWith(`${tenantRoot}${sep}`)) throw new Error('VOICEMAIL_PATH_OUTSIDE_TENANT');
    return path;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}
