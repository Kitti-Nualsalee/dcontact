/**
 * #1372 6c messages callers left in a voice flow: where FreeSWITCH writes them, and their upload to object storage.
 * A kept message (voice_voicemails.state = KEPT) of this node is uploaded, then its file is removed; the file of a
 * message discarded after recording started is removed too: a message is personal data and stays on the shared
 * volume no longer than needed.
 */
import { mkdir, chmod, open, unlink } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';

export interface VoicemailObjectArchive {
  archive(input: { tenantId: string; storageKey: string; telephonyPath: string }): Promise<void>;
}

/** A file that never appeared (the call dropped before FreeSWITCH wrote it) is given up after this long. */
const MISSING_FILE_GRACE_MS = 10 * 60_000;
/**
 * A message is touched only this long after it ended: FreeSWITCH closes the file when `uuid_record stop` or the
 * hangup reaches it, which comes after the router committed the end.
 */
export const VOICEMAIL_SETTLE_MS = 10_000;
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
    const settled = new Date(this.now().getTime() - VOICEMAIL_SETTLE_MS);
    for (const { id: tenantId } of tenants) {
      const pending = await withTenantDatabaseTransaction(database, tenantId, (tx) =>
        tx.voiceVoicemail.findMany({
          where: {
            tenantId,
            telephonyNodeId,
            state: { in: ['KEPT', 'DISCARDED'] },
            startedAt: { not: null },
            endedAt: { lt: settled },
            archivedAt: null,
            deletedAt: null,
          },
          select: { id: true, state: true, storageKey: true, telephonyPath: true, endedAt: true },
          orderBy: { endedAt: 'asc' },
          take: 20,
        }),
      ).catch((error: unknown) => {
        this.options.log('voicemail upload skipped a tenant', error);
        return [];
      });
      for (const voicemail of pending) {
        if (voicemail.state === 'DISCARDED') {
          await this.remove(tenantId, voicemail.id, voicemail.telephonyPath);
          continue;
        }
        try {
          const hostPath = this.hostPath(tenantId, voicemail.telephonyPath);
          const durationSec = await wavSeconds(hostPath);
          await this.options.archive.archive({
            tenantId,
            storageKey: voicemail.storageKey,
            telephonyPath: resolve(this.options.telephonyDirectory, voicemail.telephonyPath),
          });
          await withTenantDatabaseTransaction(database, tenantId, (tx) =>
            tx.voiceVoicemail.updateMany({
              where: { tenantId, id: voicemail.id, archivedAt: null },
              // the file says how long the caller spoke; the router only knew when it saw the end
              data: { archivedAt: this.now(), ...(durationSec === null ? {} : { durationSec }) },
            }),
          );
          uploaded.push(voicemail.id);
          await unlink(hostPath).catch(() => undefined);
        } catch (error) {
          await this.failed(tenantId, voicemail, error);
        }
      }
    }
    return uploaded;
  }

  /** A discarded message is never heard: its file goes, and the row is marked so it is not looked at again. */
  private async remove(
    tenantId: string,
    voicemailId: string,
    telephonyPath: string,
  ): Promise<void> {
    try {
      await unlink(this.hostPath(tenantId, telephonyPath)).catch((error: unknown) => {
        if ((error as { code?: string } | null)?.code !== 'ENOENT') throw error;
      });
      await withTenantDatabaseTransaction(this.options.database, tenantId, (tx) =>
        tx.voiceVoicemail.updateMany({
          where: { tenantId, id: voicemailId, state: 'DISCARDED', deletedAt: null },
          data: { deletedAt: this.now() },
        }),
      );
    } catch (error) {
      this.options.log(`voicemail ${voicemailId} file removal failed`, error);
    }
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

/** Seconds of audio in a PCM WAV file, from its header and size; null when the header is not one we read. */
export async function wavSeconds(path: string): Promise<number | null> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(44);
    const { bytesRead } = await file.read(header, 0, 44, 0);
    if (
      bytesRead < 44 ||
      header.toString('ascii', 0, 4) !== 'RIFF' ||
      header.toString('ascii', 8, 12) !== 'WAVE'
    )
      return null;
    const byteRate = header.readUInt32LE(28);
    if (byteRate === 0) return null;
    const { size } = await file.stat();
    return Math.max(0, Math.round((size - 44) / byteRate));
  } finally {
    await file.close();
  }
}
