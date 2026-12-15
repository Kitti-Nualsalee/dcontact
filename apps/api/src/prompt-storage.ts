/** #1248: object storage of voice prompt files (`S3_*`, ADR-029; `S3_BUCKET_PROMPTS`). */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { readS3Bucket, readS3Configuration } from '@d-contact/shared';
import { PROMPT_LIMITS } from './prompt-audio.js';

export interface PromptStorage {
  put(key: string, body: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
}

/** The tenant is part of the key, so one tenant's id can never name another tenant's file. */
export function promptObjectKey(tenantId: string, id: string): string {
  return `${tenantId}/${id}.wav`;
}

const TIMEOUT_MS = 12_000;
const nameOf = (error: unknown) => (error as { name?: string } | undefined)?.name;

export function configuredPromptStorage(env: NodeJS.ProcessEnv = process.env): PromptStorage {
  const { endpoint, forcePathStyle, region, accessKeyId, secretAccessKey } = readS3Configuration({
    environment: env,
    purpose: 'for voice prompt files',
  });
  const bucket = readS3Bucket('PROMPTS', env);
  const s3 = new S3Client({
    endpoint,
    forcePathStyle,
    region,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 2,
  });
  const options = () => ({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
  return {
    async put(key, body) {
      const store = () =>
        s3.send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'audio/wav' }),
          options(),
        );
      try {
        await store();
      } catch (error) {
        if (nameOf(error) !== 'NoSuchBucket') throw error;
        // the first prompt of a deployment; another API process may create the bucket at the same time
        await s3.send(new CreateBucketCommand({ Bucket: bucket }), options()).catch((failure) => {
          if (nameOf(failure) !== 'BucketAlreadyOwnedByYou') throw failure;
        });
        await store();
      }
    },
    async get(key) {
      const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), options());
      if (!result.Body || !result.ContentLength || result.ContentLength > PROMPT_LIMITS.uploadBytes)
        throw new Error('Invalid stored prompt file');
      return result.Body.transformToByteArray();
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), options());
    },
  };
}
