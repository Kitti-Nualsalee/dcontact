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
    ETag: `"${updatedAt.getTime().toString(36)}"`,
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
