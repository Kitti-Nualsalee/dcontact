import type { Prisma } from '@d-contact/db';
import { WebchatError } from './webchat-errors.js';

/**
 * #1095: what the web chat widgets and the LINE Official Accounts of a tenant have in common: the name
 * the Admin gives a channel, its optional icon and the headers an icon is served with.
 */

type Tx = Prisma.TransactionClient;
export type ChatActor = { tenantId: string; userId: string };

export const CHANNEL_NAME_MAX = 60;
export const CHANNEL_ICON_MAX_BYTES = 65_536;
export const CHANNEL_ICON_MAX_PIXELS = 1024;
/** channels of one type (widgets, Official Accounts) one tenant may have */
export const CHANNEL_MAX_PER_TYPE = 50;

export type ChannelIconMime = 'image/png' | 'image/jpeg' | 'image/webp';

/** A channel name: trimmed, 1-60 characters, no control characters. */
export function parseChannelName(value: unknown): string {
  const invalid = () => new WebchatError('VALIDATION_FAILED', { field: 'displayName' });
  if (typeof value !== 'string') throw invalid();
  const name = value.trim();
  const length = [...name].length;
  if (
    length < 1 ||
    length > CHANNEL_NAME_MAX ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name) ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(name)
  )
    throw invalid();
  return name;
}

/** The type of an image by its first bytes; the type a client declares is never used. */
export function sniffChannelIcon(bytes: Uint8Array): ChannelIconMime | null {
  const at = (offset: number, ...expected: number[]) =>
    expected.every((byte, index) => bytes[offset + index] === byte);
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return 'image/png';
  if (bytes.length >= 4 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  // RIFF <size> WEBP
  if (bytes.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50))
    return 'image/webp';
  return null;
}

/** The pixel size from the image header (PNG IHDR, JPEG SOF, WebP VP8/VP8L/VP8X); null when it cannot be read. */
export function iconDimensions(
  bytes: Uint8Array,
  mime: ChannelIconMime,
): { width: number; height: number } | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  try {
    if (mime === 'image/png') {
      if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (mime === 'image/jpeg') {
      let i = 2;
      while (i + 4 <= buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1]!;
        if (marker === 0xff) {
          i += 1;
          continue;
        }
        // markers without a length
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
          i += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) return null;
        const length = buf.readUInt16BE(i + 2);
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        )
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        if (length < 2) return null;
        i += 2 + length;
      }
      return null;
    }
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8 ') {
      if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L') {
      if (buf.length < 25 || buf[20] !== 0x2f) return null;
      return {
        width: 1 + (buf[21]! | ((buf[22]! & 0x3f) << 8)),
        height: 1 + ((buf[22]! >> 6) | (buf[23]! << 2) | ((buf[24]! & 0x0f) << 10)),
      };
    }
    if (kind === 'VP8X') {
      if (buf.length < 30) return null;
      return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Checks an uploaded icon: at most 64 KB, a real PNG, JPEG or WebP by its magic bytes. A declared content
 * type that names another image type or is not an image is refused too, so a mislabelled file is not
 * stored under a type the client chose.
 */
export function validateChannelIcon(
  bytes: Uint8Array,
  declaredType?: string | null,
): { bytes: Buffer; mime: ChannelIconMime } {
  if (bytes.length === 0) throw new WebchatError('ICON_TYPE_REJECTED', { field: 'icon' });
  if (bytes.length > CHANNEL_ICON_MAX_BYTES)
    throw new WebchatError('ICON_TOO_LARGE', { field: 'icon' });
  const mime = sniffChannelIcon(bytes);
  if (!mime) throw new WebchatError('ICON_TYPE_REJECTED', { field: 'icon' });
  const declared = (declaredType ?? '').split(';')[0]!.trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream' && declared !== mime)
    throw new WebchatError('ICON_TYPE_REJECTED', { field: 'icon' });
  const size = iconDimensions(bytes, mime);
  // a header that cannot be read is refused: nothing is stored that was not measured
  if (
    !size ||
    size.width < 1 ||
    size.height < 1 ||
    size.width > CHANNEL_ICON_MAX_PIXELS ||
    size.height > CHANNEL_ICON_MAX_PIXELS
  )
    throw new WebchatError('ICON_DIMENSIONS_REJECTED', { field: 'icon' });
  return { bytes: Buffer.from(bytes), mime };
}

/**
 * Reads an upload body with a cap: past it the rest is dropped and the upload is refused, so a client
 * cannot make the server buffer more than an icon may be.
 */
export async function readIconBody(
  request: AsyncIterable<unknown> & { resume(): unknown },
  declaredLength?: number,
) {
  const tooLarge = () => {
    request.resume();
    return new WebchatError('ICON_TOO_LARGE', { field: 'icon' });
  };
  if (
    declaredLength !== undefined &&
    Number.isFinite(declaredLength) &&
    declaredLength > CHANNEL_ICON_MAX_BYTES
  )
    throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > CHANNEL_ICON_MAX_BYTES) throw tooLarge();
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/**
 * The headers an icon is served with. The bytes are untrusted input from an Admin: the type is the sniffed
 * one, nothing may sniff it into something else and the CSP leaves a browser nothing to run.
 */
export function iconHeaders(mime: string, updatedAt: Date) {
  return {
    'Content-Type': mime,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'private, no-cache',
    ETag: iconEtag(updatedAt),
  };
}

export function iconEtag(updatedAt: Date) {
  return `"${updatedAt.getTime().toString(36)}"`;
}

/** `If-None-Match` as a cache or proxy sends it: a list, weak tags (`W/"…"`) or `*` */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return false;
  return value
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .some((tag) => tag === '*' || tag === etag);
}

/**
 * #1095 the headers of the icon a visitor's browser loads on a tenant's website: the same guards as
 * `iconHeaders`, but anyone may cache it for a short while (the URL carries the icon version, so a new icon
 * is a new URL) and another origin may show it in an <img>.
 */
export function publicIconHeaders(mime: string, updatedAt: Date) {
  return {
    ...iconHeaders(mime, updatedAt),
    'Cache-Control': 'public, max-age=300',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  };
}

/** The role is read from the database on every request; the token alone is not trusted. */
export async function chatRoleOf(tx: Tx, actor: ChatActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new WebchatError('FORBIDDEN');
  return user.role;
}

export async function chatQueueOptions(tx: Tx, tenantId: string) {
  const queues = await tx.queue.findMany({
    where: { tenantId, isActive: true },
    select: { id: true, name: true, team: { select: { name: true } } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return queues.map((queue) => ({
    id: queue.id,
    name: queue.name,
    teamName: queue.team?.name ?? null,
  }));
}

export async function chatLastSaved(
  tx: Tx,
  tenantId: string,
  row: { updatedAt: Date; updatedByUserId: string | null } | null,
): Promise<{ at: string; byName: string | null } | null> {
  if (!row) return null;
  const user = row.updatedByUserId
    ? await tx.user.findFirst({
        where: { tenantId, id: row.updatedByUserId },
        select: { displayName: true },
      })
    : null;
  return { at: row.updatedAt.toISOString(), byName: user?.displayName ?? null };
}

/** the icon of one channel as the Console and the Workspace show it */
export interface ChannelIconView {
  hasIcon: boolean;
  /** changes whenever the icon does; null without an icon. Put it in the icon URL to bust a cache */
  iconUpdatedAt: string | null;
}

export function iconView(row: {
  iconMime: string | null;
  iconUpdatedAt: Date | null;
}): ChannelIconView {
  return {
    hasIcon: row.iconMime !== null,
    iconUpdatedAt: row.iconMime !== null ? (row.iconUpdatedAt?.toISOString() ?? null) : null,
  };
}

/** The names of the queues channels point at, including a queue switched off; a queue that is gone is absent. */
export async function chatQueueNames(tx: Tx, tenantId: string, ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  const rows = wanted.length
    ? await tx.queue.findMany({
        where: { tenantId, id: { in: wanted } },
        select: { id: true, name: true },
      })
    : [];
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return (id: string | null) => (id ? (names.get(id) ?? null) : null);
}

/** Throws when the tenant already has the most channels of one type; call under the tenant's write lock. */
export function checkChannelLimit(count: number) {
  if (count >= CHANNEL_MAX_PER_TYPE) throw new WebchatError('CHANNEL_LIMIT_REACHED');
}
