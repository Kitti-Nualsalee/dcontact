/**
 * #1248: prompt files where FreeSWITCH can read them (ADR-042 section 11).
 *
 * The library keeps a file in object storage under `<tenant_id>/<id>.wav` and never changes it, so a copy on the
 * directory shared with FreeSWITCH stays valid. A file is fetched the first time a call needs it. A copy nobody
 * used for a week is removed, which also removes the copies of files deleted from the library.
 */
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { S3Configuration } from '@d-contact/shared';

const DAY_MS = 86_400_000;
const KEEP_MS = 7 * DAY_MS;
const FETCH_TIMEOUT_MS = 4_000;
/** A file that could not be fetched is not asked for again on every prompt. */
const RETRY_AFTER_MS = 30_000;
const MAX_BYTES = 8 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The path becomes part of an ESL command, where spaces and commas separate arguments. */
const safePath = /^\/[A-Za-z0-9_./-]+$/;

export interface PromptObjectReader {
  get(key: string): Promise<Uint8Array>;
}

export function s3PromptReader(s3: S3Configuration, bucket: string): PromptObjectReader {
  const client = new S3Client({
    endpoint: s3.endpoint,
    forcePathStyle: s3.forcePathStyle,
    region: s3.region,
    credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey },
    maxAttempts: 2,
  });
  return {
    async get(key) {
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!result.Body || !result.ContentLength || result.ContentLength > MAX_BYTES)
        throw new Error('invalid stored prompt file');
      return result.Body.transformToByteArray();
    },
  };
}

export class VoicePromptFiles {
  private readonly fetching = new Map<string, Promise<string | undefined>>();
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly options: {
      reader: PromptObjectReader;
      /** the shared directory as FreeSWITCH sees it */
      telephonyDirectory: string;
      /** the same directory as this process sees it */
      hostDirectory: string;
      log?: (message: string, error?: unknown) => void;
      now?: () => number;
    },
  ) {
    if (!safePath.test(options.telephonyDirectory))
      throw new Error('FREESWITCH_PROMPTS_DIR must be an absolute path of plain characters');
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  /** Paths FreeSWITCH can play, in order; files that cannot be had are left out. Never fails. */
  async paths(tenantId: string, clips: readonly string[]): Promise<string[]> {
    const found = await Promise.all(clips.map((id) => this.path(tenantId, id)));
    return found.filter((path): path is string => path !== undefined);
  }

  private path(tenantId: string, id: string): Promise<string | undefined> {
    if (!uuid.test(tenantId) || !uuid.test(id)) return Promise.resolve(undefined);
    const key = `${tenantId}/${id}.wav`;
    const running = this.fetching.get(key);
    if (running) return running;
    const work = this.ensure(tenantId, key).finally(() => this.fetching.delete(key));
    this.fetching.set(key, work);
    return work;
  }

  private async ensure(tenantId: string, key: string): Promise<string | undefined> {
    const file = resolve(this.options.hostDirectory, key);
    const path = `${this.options.telephonyDirectory}/${key}`;
    try {
      const existing = await stat(file).catch(() => undefined);
      if (existing?.size) {
        const now = this.now();
        if (now - existing.mtimeMs > DAY_MS)
          await utimes(file, now / 1_000, now / 1_000).catch(() => undefined);
        return path;
      }
      if (this.now() - (this.failedAt.get(key) ?? -Infinity) < RETRY_AFTER_MS) return undefined;
      const body = await this.options.reader.get(key);
      const directory = resolve(this.options.hostDirectory, tenantId);
      await mkdir(directory, { recursive: true });
      // FreeSWITCH reads as another user
      await chmod(directory, 0o755).catch(() => undefined);
      const draft = join(directory, `.${randomUUID()}.tmp`);
      try {
        await writeFile(draft, body, { mode: 0o644 });
        await rename(draft, file);
      } catch (error) {
        await rm(draft, { force: true }).catch(() => undefined);
        throw error;
      }
      this.failedAt.delete(key);
      return path;
    } catch (error) {
      if (this.failedAt.size >= 1_000) this.failedAt.clear();
      this.failedAt.set(key, this.now());
      this.options.log?.(
        `voice prompt ${key} skipped`,
        error instanceof Error ? `${error.name}: ${error.message}` : error,
      );
      return undefined;
    }
  }

  /** Removes the copies nobody used for a week and drafts left by a crash. */
  async prune(): Promise<number> {
    const { hostDirectory } = this.options;
    let removed = 0;
    for (const tenant of await readdir(hostDirectory).catch(() => [] as string[])) {
      if (!uuid.test(tenant)) continue;
      for (const name of await readdir(join(hostDirectory, tenant)).catch(() => [] as string[])) {
        const file = join(hostDirectory, tenant, name);
        const info = await stat(file).catch(() => undefined);
        if (!info?.isFile()) continue;
        if (this.now() - info.mtimeMs < (name.endsWith('.tmp') ? DAY_MS : KEEP_MS)) continue;
        await rm(file, { force: true });
        removed++;
      }
    }
    return removed;
  }
}
