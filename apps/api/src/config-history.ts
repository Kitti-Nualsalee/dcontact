import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import {
  CONFIG_AUDIT_SOURCES,
  CONFIG_HISTORY_MODULES,
  CONFIG_OBJECTS,
  TECHNICAL_FIELDS,
  configAuditSql,
  type AuditSource,
  type ConfigHistoryFilter,
  type ConfigHistoryModule,
  type ConfigObjectType,
} from './config-history-sources.js';

/** #1321 (AM6): who changed which setting, when and why, over every settings module of the tenant */
export interface ConfigHistoryActor {
  tenantId: string;
  userId: string;
  roles: readonly string[];
}

type Shown = string | number | boolean | null;
export interface ConfigChange {
  field: string;
  /** present only for a field whose value may be shown */
  before?: Shown;
  after?: Shown;
}
export interface ConfigHistoryItem {
  id: string;
  at: string;
  module: ConfigHistoryModule;
  action: string;
  actor: { id: string | null; name: string | null };
  object: { type: ConfigObjectType; id: string | null; name: string | null };
  changes: ConfigChange[];
  reason: string | null;
}
export interface ConfigHistoryPage {
  items: ConfigHistoryItem[];
  nextCursor: string | null;
  /** who can be chosen in the filter; only on the first page */
  actors?: { id: string; name: string }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LIMIT = 200;
const MAX_TEXT = 200;

const invalid = (field: string) => new BadRequestException({ code: 'VALIDATION_FAILED', field });

function optional(query: Record<string, unknown>, field: string): string | undefined {
  const value = query[field];
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 300) throw invalid(field);
  return value;
}

function uuid(query: Record<string, unknown>, field: string): string | undefined {
  const value = optional(query, field);
  if (value !== undefined && !UUID.test(value)) throw invalid(field);
  return value?.toLowerCase();
}

function instant(query: Record<string, unknown>, field: string): Date | undefined {
  const value = optional(query, field);
  if (value === undefined) return undefined;
  const date = new Date(value);
  // an instant, not a local time that would depend on the zone of this server
  if (!/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(date.getTime())) throw invalid(field);
  return date;
}

const encodeCursor = (at: string, key: string) =>
  Buffer.from(JSON.stringify([at, key])).toString('base64url');

function cursor(query: Record<string, unknown>): ConfigHistoryFilter['before'] {
  const value = optional(query, 'cursor');
  if (value === undefined) return undefined;
  try {
    const [at, key] = JSON.parse(Buffer.from(value, 'base64url').toString()) as unknown[];
    if (
      typeof at === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(at) &&
      Number.isFinite(Date.parse(at)) &&
      typeof key === 'string' &&
      /^[A-Za-z]+:[0-9a-f-]{36}$/.test(key)
    )
      return { at, key };
  } catch {
    // not one of ours
  }
  throw invalid('cursor');
}

export function parseConfigHistoryQuery(query: Record<string, unknown>) {
  const module = optional(query, 'module');
  if (module !== undefined && !(CONFIG_HISTORY_MODULES as readonly string[]).includes(module))
    throw invalid('module');
  const from = instant(query, 'from');
  const to = instant(query, 'to');
  if (from && to && from >= to) throw invalid('to');
  const limit = optional(query, 'limit');
  if (limit !== undefined && (!/^\d{1,3}$/.test(limit) || +limit < 1 || +limit > MAX_LIMIT))
    throw invalid('limit');
  return {
    module: module as ConfigHistoryModule | undefined,
    actorUserId: uuid(query, 'actorId'),
    objectId: uuid(query, 'objectId'),
    from,
    to,
    before: cursor(query),
    limit: limit === undefined ? 50 : +limit,
  };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function shown(value: unknown): Shown {
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string')
    return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  return null;
}

/** what changed, showing only what the source allows */
export function configChanges(
  source: Pick<AuditSource, 'fields'>,
  row: { before: unknown; after: unknown; keys: string[] | null },
): ConfigChange[] {
  const before = record(row.before);
  const after = record(row.after);
  const keys =
    row.keys ??
    [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (key) =>
        !TECHNICAL_FIELDS.has(key) &&
        JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null),
    );
  const changes: ConfigChange[] = [];
  let other = false;
  for (const key of keys) {
    const show = Object.hasOwn(source.fields, key) ? source.fields[key] : undefined;
    if (!show) other = true;
    else if (show === 'value' && (Object.hasOwn(before, key) || Object.hasOwn(after, key)))
      changes.push({ field: key, before: shown(before[key]), after: shown(after[key]) });
    else changes.push({ field: key });
  }
  // a first snapshot holds everything: what is not listed is worth a mention only when it is all there is
  if (other && (changes.length === 0 || row.keys || Object.keys(before).length > 0))
    changes.push({ field: 'other' });
  return changes;
}

type Row = {
  at: string;
  key: string;
  source: string;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  object_id: string | null;
  name: string | null;
  before: unknown;
  after: unknown;
  keys: string[] | null;
  reason: string | null;
};

const SOURCES = new Map(CONFIG_AUDIT_SOURCES.map((source) => [source.id, source]));

async function currentNames(tx: Prisma.TransactionClient, tenantId: string, rows: readonly Row[]) {
  const wanted = new Map<ConfigObjectType, Set<string>>();
  for (const row of rows) {
    const type = SOURCES.get(row.source)!.actions[row.action]![1];
    if (CONFIG_OBJECTS[type] && row.object_id)
      wanted.set(type, (wanted.get(type) ?? new Set()).add(row.object_id));
  }
  const names = new Map<string, string>();
  for (const [type, ids] of wanted) {
    const [table, column] = CONFIG_OBJECTS[type]!;
    const found = await tx.$queryRaw<{ id: string; name: string }[]>(
      Prisma.sql`SELECT id::text, ${Prisma.raw(column)} AS name FROM ${Prisma.raw(table)}
        WHERE tenant_id = ${tenantId}::uuid AND id::text IN (${Prisma.join([...ids])})`,
    );
    for (const { id, name } of found) names.set(`${type}:${id}`, name);
  }
  return names;
}

/** An Admin by the database, or the compliance role of the token, which has no row of its own there. */
async function authorize(tx: Prisma.TransactionClient, actor: ConfigHistoryActor) {
  if (actor.roles.includes('compliance')) return;
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN') throw new ForbiddenException({ code: 'FORBIDDEN' });
}

export async function readConfigHistory(
  database: PrismaClient,
  actor: ConfigHistoryActor,
  rawQuery: Record<string, unknown>,
): Promise<ConfigHistoryPage> {
  const { limit, ...filter } = parseConfigHistoryQuery(rawQuery);
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await authorize(tx, actor);
    const sources = CONFIG_AUDIT_SOURCES.filter(
      (source) => !filter.module || source.module === filter.module,
    ).map((source) => configAuditSql(source, { ...filter, tenantId: actor.tenantId }, limit + 1));
    const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
      SELECT to_char(h.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, h.key, h.source,
        h.actor_id::text, u.display_name AS actor_name, h.action, h.object_id, h.name, h.before, h.after, h.keys, h.reason
      FROM (${Prisma.join(sources, ' UNION ALL ')}) h
      LEFT JOIN users u ON u.tenant_id = ${actor.tenantId}::uuid AND u.id = h.actor_id
      ORDER BY h.at DESC, h.key DESC LIMIT ${limit + 1}`);
    const page = rows.slice(0, limit);
    const names = await currentNames(tx, actor.tenantId, page);
    const last = page.at(-1);
    const shownActors = [
      ...new Set([filter.actorUserId, ...page.map((row) => row.actor_id)]),
    ].filter((id) => typeof id === 'string');
    return {
      items: page.map((row) => {
        const source = SOURCES.get(row.source)!;
        const [action, type] = source.actions[row.action]!;
        return {
          id: row.key,
          at: row.at,
          module: source.module,
          action,
          actor: { id: row.actor_id, name: row.actor_name },
          object: {
            type,
            id: row.object_id,
            name: names.get(`${type}:${row.object_id}`) ?? row.name,
          },
          changes: configChanges(source, row),
          reason: row.reason?.trim() || null,
        };
      }),
      nextCursor: rows.length > limit && last ? encodeCursor(last.at, last.key) : null,
      ...(filter.before
        ? {}
        : {
            actors: (
              await tx.user.findMany({
                where: {
                  tenantId: actor.tenantId,
                  OR: [
                    { role: { in: ['ADMIN', 'SUPERVISOR'] } },
                    // someone who is no Admin any more can still be picked from what is shown
                    { id: { in: shownActors } },
                  ],
                },
                orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
                select: { id: true, displayName: true },
                take: 500,
              })
            ).map(({ id, displayName }) => ({ id, name: displayName })),
          }),
    };
  });
}
