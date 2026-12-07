import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createConnection } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { readS3Configuration } from '@d-contact/shared';

export const CHAT_FILE_MAX = 20_000_000;

/** Types a browser shows on its own; everything else is download only */
const CHAT_PREVIEW_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

export function canPreviewChatFile(contentType: string) {
  return CHAT_PREVIEW_TYPES.includes(contentType);
}

/** What a file grant is signed for: a preview grant does not open a download, nor the reverse */
export function chatGrantSubject(tenantId: string, actor: string, id: string, preview: boolean) {
  return `${tenantId}:${actor}:${id}${preview ? ':preview' : ''}`;
}

const OFFICE = {
  docx: [
    'word/document.xml',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  xlsx: ['xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  pptx: [
    'ppt/presentation.xml',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
} as const;

export function chatFileType(name: string, bytes: Buffer): string | undefined {
  const ext = name.split('.').pop()?.toLowerCase();
  const ascii = (start: number, end: number) => bytes.toString('ascii', start, end);
  if (
    ext === 'pdf' &&
    ascii(0, 5) === '%PDF-' &&
    bytes.subarray(-1024).includes(Buffer.from('%%EOF'))
  )
    return 'application/pdf';
  if ((ext === 'jpeg' || ext === 'jpg') && bytes.length >= 4 && bytes.readUIntBE(0, 3) === 0xffd8ff)
    return 'image/jpeg';
  if (
    ext === 'png' &&
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
    ascii(12, 16) === 'IHDR'
  )
    return 'image/png';
  if (ext === 'webp' && bytes.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
    return 'image/webp';
  if (
    ext === 'heic' &&
    bytes.length >= 16 &&
    ascii(4, 8) === 'ftyp' &&
    ['heic', 'heix'].includes(ascii(8, 12))
  )
    return 'image/heic';
  if (ext === 'txt' || ext === 'csv') {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      // eslint-disable-next-line no-control-regex
      if (text && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text))
        return ext === 'txt' ? 'text/plain' : 'text/csv';
    } catch {}
  }
  if (ext && Object.hasOwn(OFFICE, ext)) {
    const [part, mime] = OFFICE[ext as keyof typeof OFFICE];
    if (isOfficeArchive(bytes, part, mime)) return mime;
  }
  return undefined;
}

function isOfficeArchive(data: Buffer, part: string, mime: string): boolean {
  try {
    if (data.readUInt32LE(0) !== 0x04034b50) return false;
    const end = data.lastIndexOf(Buffer.from('504b0506', 'hex'));
    if (end < 0 || end + 22 > data.length || end + 22 + data.readUInt16LE(end + 20) !== data.length)
      return false;
    if (data.readUInt32LE(end + 4) !== 0) return false;
    const total = data.readUInt16LE(end + 10);
    let offset = data.readUInt32LE(end + 16);
    if (total === 0 || total > 2048 || offset + data.readUInt32LE(end + 12) !== end) return false;
    const names = new Set<string>();
    let manifest = '';
    let expandedBytes = 0;
    for (let index = 0; index < total; index += 1) {
      if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) return false;
      const flags = data.readUInt16LE(offset + 8);
      const method = data.readUInt16LE(offset + 10);
      const size = data.readUInt32LE(offset + 20);
      expandedBytes += data.readUInt32LE(offset + 24);
      const length = data.readUInt16LE(offset + 28);
      const local = data.readUInt32LE(offset + 42);
      const name = data.toString('utf8', offset + 46, offset + 46 + length);
      if (
        flags & 1 ||
        ![0, 8].includes(method) ||
        expandedBytes > 100_000_000 ||
        names.has(name) ||
        name.startsWith('/') ||
        name.includes('\\') ||
        name.split('/').includes('..') ||
        /vbaProject|\.exe$|\.dll$/i.test(name)
      )
        return false;
      names.add(name);
      if (name === '[Content_Types].xml') {
        if (data.readUInt32LE(local) !== 0x04034b50 || size > 1_000_000) return false;
        const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
        if (start + size > offset) return false;
        const bytes = data.subarray(start, start + size);
        manifest = (
          method === 8 ? inflateRawSync(bytes, { maxOutputLength: 1_000_000 }) : bytes
        ).toString('utf8');
      }
      offset += 46 + length + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
    }
    return (
      offset === end &&
      names.has('_rels/.rels') &&
      names.has(part) &&
      manifest.includes(`/${part}`) &&
      manifest.includes(`${mime}.main+xml`)
    );
  } catch {
    return false;
  }
}

export function digestChatFile(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface InternalChatMedia {
  readonly origin: string;
  put(key: string, body: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
  scan(bytes: Uint8Array): Promise<'READY' | 'REJECTED'>;
  sign(subject: string, expires: number): string;
}

export function configuredInternalChatMedia(env = process.env): InternalChatMedia | undefined {
  const {
    S3_BUCKET_COLLAB: bucket,
    CHAT_CLAMD_HOST: host,
    CHAT_MEDIA_ORIGIN: media,
    CHAT_MEDIA_SIGNING_KEY: secret,
  } = env;
  if (!bucket || !host || !media || !secret || secret.length < 32) return undefined;
  const url = new URL(media);
  if (
    url.origin !== media ||
    (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')
  )
    throw new Error('Invalid internal chat media origin');
  const { endpoint, forcePathStyle, region, accessKeyId, secretAccessKey } = readS3Configuration({
    environment: env,
    requireExplicit: true,
    purpose: 'for internal chat',
  });
  const s3 = new S3Client({
    endpoint,
    forcePathStyle,
    region,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 2,
  });
  return {
    origin: url.origin,
    async put(key, body) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/octet-stream',
        }),
        { abortSignal: AbortSignal.timeout(12_000) },
      );
    },
    async get(key) {
      const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(12_000),
      });
      if (!result.Body || !result.ContentLength || result.ContentLength > CHAT_FILE_MAX)
        throw new Error('Invalid stored chat file');
      return result.Body.transformToByteArray();
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(12_000),
      });
    },
    scan: (bytes) => scanChatFile(host, Number(env.CHAT_CLAMD_PORT ?? 3310), bytes),
    sign: (subject, expires) =>
      createHmac('sha256', secret).update(`${subject}:${expires}`).digest('hex'),
  };
}

export function validChatFileGrant(
  media: InternalChatMedia,
  subject: string,
  expires: number,
  signature: string,
) {
  return (
    Number.isSafeInteger(expires) &&
    expires > Date.now() &&
    expires <= Date.now() + 5 * 60_000 &&
    /^[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(media.sign(subject, expires), 'hex'))
  );
}

export function scanChatFile(
  host: string,
  port: number,
  bytes: Uint8Array,
): Promise<'READY' | 'REJECTED'> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const timeout = setTimeout(
      () => socket.destroy(new Error('Internal chat scanner timeout')),
      12_000,
    );
    let reply = '';
    socket.on('error', reject);
    socket.once('close', () => {
      clearTimeout(timeout);
      reject(new Error('Internal chat scanner disconnected'));
    });
    socket.once('connect', () => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      socket.write('zINSTREAM\0');
      socket.write(length);
      socket.write(bytes);
      socket.write(Buffer.alloc(4));
    });
    socket.on('data', (part: Buffer) => {
      reply += part.toString('utf8');
      if (reply.length > 4096) socket.destroy(new Error('Invalid internal chat scanner reply'));
      else if (reply.includes('\0')) {
        const verdict = reply.split('\0')[0];
        if (verdict === 'stream: OK') resolve('READY');
        else if (verdict?.startsWith('stream: ') && verdict.endsWith(' FOUND')) resolve('REJECTED');
        else reject(new Error('Internal chat scanner failed'));
        socket.destroy();
      }
    });
  });
}
