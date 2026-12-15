/**
 * #AM3: tenant-defined dispositions (the outcome an Agent records when work ends).
 *
 * Each disposition maps to one outcome kind, the two platform codes every result has always carried
 * (`CUSTOMER_ASSISTED`, `FOLLOW_UP_REQUIRED`). The wrap-up result and `interaction.outcome_recorded`
 * keep carrying the kind, so reports, Journey and history read as before; the chosen disposition is
 * stored next to it as it read at the time.
 *
 * A set is the ordered list a queue offers. One set per tenant is the default: a queue without a binding
 * offers it, with the choice required and no default, which is today's behaviour. Dispositions are
 * disabled, never deleted. Every change writes `disposition_audit_events` in the same transaction.
 * A tenant gets the two original outcomes in a default set the first time anything here reads it.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { findActiveAgent } from './active-agent.js';

type Tx = Prisma.TransactionClient;
export type DispositionActor = { tenantId: string; userId: string };

export const OUTCOME_KINDS = ['CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED'] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

export const DISPOSITION_LIMITS = Object.freeze({
  dispositions: 200,
  sets: 50,
  itemsPerSet: 50,
});

/** AM2.2: how long an Agent may take to record a call, and the note they start from */
export const WRAPUP_LIMIT_SEC = Object.freeze({ least: 15, most: 1800 });
export const NOTE_TEMPLATE_MAX = 1000;

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DispositionView {
  id: string;
  code: string;
  nameTh: string;
  nameEn: string;
  category: string | null;
  outcomeKind: OutcomeKind;
  enabled: boolean;
  updatedAt: string;
}

export interface DispositionSetView {
  id: string;
  name: string;
  isDefault: boolean;
  /** disposition ids in the order Agents see them */
  items: string[];
  updatedAt: string;
  /** queues bound to this set; a default set also serves every queue without a binding */
  queues: { id: string; name: string }[];
}

export interface QueueBindingView {
  queueId: string;
  queueName: string;
  /** `null` = the tenant default set */
  setId: string | null;
  required: boolean;
  defaultDispositionId: string | null;
  /** AM2.2: a call is closed this long after it ended; `null` = no limit */
  wrapupLimitSec: number | null;
  noteTemplate: string | null;
  /** `null` until the first save */
  updatedAt: string | null;
}

export interface AgentDispositionOption {
  id: string;
  code: string;
  name: { th: string; en: string };
  category: string | null;
  outcomeKind: OutcomeKind;
}

export interface AgentDispositionChoices {
  required: boolean;
  defaultDispositionId: string | null;
  dispositions: AgentDispositionOption[];
}

/** AM2.2: what the queue asks of the Agent besides the choice */
export interface AgentAfterWork {
  noteTemplate: string | null;
  /** seconds until the limit of the queue closes this call, never below 0; `null` = no limit */
  closesInSec: number | null;
}

// ---------------------------------------------------------------------------------------------
// validation

const invalid = (field?: string) =>
  new BadRequestException({ code: 'VALIDATION_FAILED', ...(field ? { field } : {}) });

function objectBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const input = body as Record<string, unknown>;
  const unknownKey = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknownKey) throw invalid(unknownKey);
  return input;
}

export function dispositionUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid(field);
  return value.toLowerCase();
}

function text(value: unknown, field: string, max = 80): string {
  if (typeof value !== 'string') throw invalid(field);
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if ([...trimmed].length < 1 || [...trimmed].length > max || /[\u0000-\u001f]/.test(trimmed))
    throw invalid(field);
  return trimmed;
}

function optionalText(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return text(value, field);
}

function outcomeKind(value: unknown, field = 'outcomeKind'): OutcomeKind {
  if (!OUTCOME_KINDS.includes(value as OutcomeKind)) throw invalid(field);
  return value as OutcomeKind;
}

function timestamp(value: unknown, field: string): Date {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw invalid(field);
  return new Date(value);
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw invalid(field);
  return value;
}

/** AM2.2: seconds, `null` for no limit, `undefined` when the client did not send it */
function wrapupLimit(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return value;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < WRAPUP_LIMIT_SEC.least ||
    value > WRAPUP_LIMIT_SEC.most
  )
    throw invalid('wrapupLimitSec');
  return value;
}

/** AM2.2: may hold several lines; an empty one is no template */
function noteTemplate(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') throw invalid('noteTemplate');
  const template = value.replace(/\r\n/g, '\n').trim();
  if (
    [...template].length > NOTE_TEMPLATE_MAX ||
    /[\u0000-\u0009\u000b-\u001f]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
      template,
    )
  )
    throw invalid('noteTemplate');
  return template || null;
}

function idList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > DISPOSITION_LIMITS.itemsPerSet) throw invalid(field);
  const ids = value.map((item) => dispositionUuid(item, field));
  if (new Set(ids).size !== ids.length) throw invalid(field);
  return ids;
}

// ---------------------------------------------------------------------------------------------
// shared reads

async function role(tx: Tx, actor: DispositionActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR')
    throw new ForbiddenException({ code: 'FORBIDDEN' });
  return user.role;
}

async function admin(tx: Tx, actor: DispositionActor): Promise<void> {
  if ((await role(tx, actor)) !== 'ADMIN') throw new ForbiddenException({ code: 'FORBIDDEN' });
}

/** One writer per tenant: limits, the default flag and set membership are checked under it. */
async function lock(tx: Tx, tenantId: string): Promise<void> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:dispositions:${tenantId}`}, 0))`,
  );
}

/**
 * Gives a tenant without a default set the two original outcomes in one. Idempotent; a tenant that
 * already has a default set (whatever it holds now) is left alone.
 */
export async function ensureDefaultDispositions(tx: Tx, tenantId: string): Promise<void> {
  const existing = await tx.dispositionSet.findFirst({
    where: { tenantId, isDefault: true },
    select: { id: true },
  });
  if (existing) return;
  await lock(tx, tenantId);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO dispositions (tenant_id, code, name_th, name_en, outcome_kind)
    VALUES (${tenantId}::uuid, 'CUSTOMER_ASSISTED', ${DEFAULT_NAMES.CUSTOMER_ASSISTED.th}, ${DEFAULT_NAMES.CUSTOMER_ASSISTED.en}, 'CUSTOMER_ASSISTED'),
           (${tenantId}::uuid, 'FOLLOW_UP_REQUIRED', ${DEFAULT_NAMES.FOLLOW_UP_REQUIRED.th}, ${DEFAULT_NAMES.FOLLOW_UP_REQUIRED.en}, 'FOLLOW_UP_REQUIRED')
    ON CONFLICT (tenant_id, code) DO NOTHING`);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO disposition_sets (tenant_id, name, is_default)
    SELECT ${tenantId}::uuid, 'Default', true
    WHERE NOT EXISTS (SELECT 1 FROM disposition_sets WHERE tenant_id = ${tenantId}::uuid AND is_default)
    ON CONFLICT (tenant_id, name) DO UPDATE SET is_default = true, updated_at = now()`);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO disposition_set_items (tenant_id, set_id, disposition_id, position)
    SELECT s.tenant_id, s.id, d.id, CASE d.code WHEN 'CUSTOMER_ASSISTED' THEN 0 ELSE 1 END
    FROM disposition_sets s
    JOIN dispositions d ON d.tenant_id = s.tenant_id AND d.code IN ('CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED')
    WHERE s.tenant_id = ${tenantId}::uuid AND s.is_default
      AND NOT EXISTS (SELECT 1 FROM disposition_set_items i WHERE i.set_id = s.id)
    ON CONFLICT DO NOTHING`);
}

/** The names a new tenant's two starting dispositions get; an Admin renames them freely. */
const DEFAULT_NAMES = {
  CUSTOMER_ASSISTED: { th: 'ช่วยลูกค้าแล้ว', en: 'Customer assisted' }, // allow-thai: seed name stored for new tenants
  FOLLOW_UP_REQUIRED: { th: 'ต้องติดตามต่อ', en: 'Follow-up required' }, // allow-thai: seed name stored for new tenants
} as const;

type DispositionRow = {
  id: string;
  code: string;
  nameTh: string;
  nameEn: string;
  category: string | null;
  outcomeKind: string;
  enabled: boolean;
  updatedAt: Date;
};

const dispositionView = (row: DispositionRow): DispositionView => ({
  id: row.id,
  code: row.code,
  nameTh: row.nameTh,
  nameEn: row.nameEn,
  category: row.category,
  outcomeKind: row.outcomeKind as OutcomeKind,
  enabled: row.enabled,
  updatedAt: row.updatedAt.toISOString(),
});

async function setItems(tx: Tx, tenantId: string): Promise<Map<string, string[]>> {
  const rows = await tx.dispositionSetItem.findMany({
    where: { tenantId },
    orderBy: [{ setId: 'asc' }, { position: 'asc' }],
    select: { setId: true, dispositionId: true },
  });
  const items = new Map<string, string[]>();
  for (const row of rows)
    items.set(row.setId, [...(items.get(row.setId) ?? []), row.dispositionId]);
  return items;
}

export async function listDispositions(database: PrismaClient, actor: DispositionActor) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const actorRole = await role(tx, actor);
    await ensureDefaultDispositions(tx, actor.tenantId);
    return readAll(tx, actor.tenantId, actorRole === 'ADMIN');
  });
}

async function readAll(tx: Tx, tenantId: string, canEdit: boolean) {
  const [dispositions, sets, items, queues, bindings] = await Promise.all([
    tx.disposition.findMany({
      where: { tenantId },
      orderBy: [{ category: { sort: 'asc', nulls: 'first' } }, { nameEn: 'asc' }, { id: 'asc' }],
    }),
    tx.dispositionSet.findMany({
      where: { tenantId },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    }),
    setItems(tx, tenantId),
    tx.queue.findMany({
      where: { tenantId },
      orderBy: [{ name: 'asc' }],
      select: { id: true, name: true },
    }),
    tx.queueDispositionSettings.findMany({ where: { tenantId } }),
  ]);
  const bindingOf = new Map(bindings.map((row) => [row.queueId, row]));
  const queueViews: QueueBindingView[] = queues.map((queue) => {
    const binding = bindingOf.get(queue.id);
    return {
      queueId: queue.id,
      queueName: queue.name,
      setId: binding?.setId ?? null,
      required: binding?.required ?? true,
      defaultDispositionId: binding?.defaultDispositionId ?? null,
      wrapupLimitSec: binding?.wrapupLimitSec ?? null,
      noteTemplate: binding?.noteTemplate ?? null,
      updatedAt: binding?.updatedAt.toISOString() ?? null,
    };
  });
  return {
    canEdit,
    limits: DISPOSITION_LIMITS,
    dispositions: dispositions.map(dispositionView),
    sets: sets.map((set): DispositionSetView => ({
      id: set.id,
      name: set.name,
      isDefault: set.isDefault,
      items: items.get(set.id) ?? [],
      updatedAt: set.updatedAt.toISOString(),
      queues: queueViews
        .filter((queue) => queue.setId === set.id)
        .map((queue) => ({ id: queue.queueId, name: queue.queueName })),
    })),
    queues: queueViews,
  };
}

async function audit(
  tx: Tx,
  actor: DispositionActor,
  correlationId: string,
  action: string,
  targetId: string,
  before: unknown,
  after: unknown,
): Promise<void> {
  await tx.dispositionAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action,
      targetId,
      ...(before !== null ? { before: before as Prisma.InputJsonValue } : {}),
      ...(after !== null ? { after: after as Prisma.InputJsonValue } : {}),
      correlationId,
    },
  });
}

const stale = () => new ConflictException({ code: 'STALE' });
const sameInstant = (a: Date, b: Date) => a.getTime() === b.getTime();

/** Runs a write as Admin under the tenant lock: uniqueness and limits are checked under it. */
async function write<T>(
  database: PrismaClient,
  actor: DispositionActor,
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await admin(tx, actor);
    await ensureDefaultDispositions(tx, actor.tenantId);
    await lock(tx, actor.tenantId);
    return run(tx);
  });
}

async function nameFree(tx: Tx, tenantId: string, name: string, except: string | null) {
  const taken = await tx.dispositionSet.findFirst({
    where: { tenantId, name, ...(except ? { id: { not: except } } : {}) },
    select: { id: true },
  });
  if (taken) throw new ConflictException({ code: 'NAME_TAKEN', field: 'name' });
}

// ---------------------------------------------------------------------------------------------
// dispositions

export async function createDisposition(
  database: PrismaClient,
  actor: DispositionActor,
  body: unknown,
  correlationId: string,
): Promise<DispositionView> {
  const input = objectBody(body, ['code', 'nameTh', 'nameEn', 'category', 'outcomeKind']);
  if (typeof input.code !== 'string' || !CODE.test(input.code)) throw invalid('code');
  const data = {
    code: input.code,
    nameTh: text(input.nameTh, 'nameTh'),
    nameEn: text(input.nameEn, 'nameEn'),
    category: optionalText(input.category, 'category'),
    outcomeKind: outcomeKind(input.outcomeKind),
  };
  return write(database, actor, async (tx) => {
    if (
      (await tx.disposition.count({ where: { tenantId: actor.tenantId } })) >=
      DISPOSITION_LIMITS.dispositions
    )
      throw new UnprocessableEntityException({ code: 'LIMIT_REACHED' });
    if (
      await tx.disposition.findFirst({
        where: { tenantId: actor.tenantId, code: data.code },
        select: { id: true },
      })
    )
      throw new ConflictException({ code: 'CODE_TAKEN', field: 'code' });
    const row = await tx.disposition.create({ data: { tenantId: actor.tenantId, ...data } });
    const view = dispositionView(row);
    await audit(tx, actor, correlationId, 'DISPOSITION_CREATED', row.id, null, view);
    return view;
  });
}

export async function updateDisposition(
  database: PrismaClient,
  actor: DispositionActor,
  id: string,
  body: unknown,
  correlationId: string,
): Promise<DispositionView> {
  const dispositionId = dispositionUuid(id, 'id');
  const input = objectBody(body, [
    'expectedUpdatedAt',
    'nameTh',
    'nameEn',
    'category',
    'outcomeKind',
    'enabled',
  ]);
  const expected = timestamp(input.expectedUpdatedAt, 'expectedUpdatedAt');
  const data = {
    nameTh: text(input.nameTh, 'nameTh'),
    nameEn: text(input.nameEn, 'nameEn'),
    category: optionalText(input.category, 'category'),
    outcomeKind: outcomeKind(input.outcomeKind),
    enabled: bool(input.enabled, 'enabled'),
  };
  return write(database, actor, async (tx) => {
    const current = await tx.disposition.findFirst({
      where: { tenantId: actor.tenantId, id: dispositionId },
    });
    if (!current) throw new NotFoundException({ code: 'NOT_FOUND' });
    if (!sameInstant(current.updatedAt, expected)) throw stale();
    if (!data.enabled && current.enabled) {
      const defaults = await tx.queueDispositionSettings.findMany({
        where: { tenantId: actor.tenantId, defaultDispositionId: dispositionId },
        select: { queueId: true },
      });
      if (defaults.length)
        throw new ConflictException({
          code: 'DISPOSITION_IS_DEFAULT',
          queues: await queueRefs(
            tx,
            actor.tenantId,
            defaults.map((row) => row.queueId),
          ),
        });
      // every set must keep at least one enabled disposition, or its Agents could not close work
      const emptied = await tx.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`
        SELECT s.id, s.name FROM disposition_sets s
        WHERE s.tenant_id = ${actor.tenantId}::uuid
          AND EXISTS (SELECT 1 FROM disposition_set_items i
            WHERE i.tenant_id = s.tenant_id AND i.set_id = s.id AND i.disposition_id = ${dispositionId}::uuid)
          AND NOT EXISTS (SELECT 1 FROM disposition_set_items i
            JOIN dispositions d ON d.tenant_id = i.tenant_id AND d.id = i.disposition_id
            WHERE i.tenant_id = s.tenant_id AND i.set_id = s.id AND d.enabled AND d.id <> ${dispositionId}::uuid)
        ORDER BY s.name`);
      if (emptied.length)
        throw new ConflictException({ code: 'SET_WOULD_BE_EMPTY', sets: emptied });
    }
    const row = await tx.disposition.update({
      where: { id: dispositionId },
      data: { ...data, updatedAt: new Date() },
    });
    const view = dispositionView(row);
    await audit(
      tx,
      actor,
      correlationId,
      'DISPOSITION_UPDATED',
      row.id,
      dispositionView(current),
      view,
    );
    return view;
  });
}

async function queueRefs(tx: Tx, tenantId: string, ids: string[]) {
  return tx.queue.findMany({
    where: { tenantId, id: { in: ids } },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
}

// ---------------------------------------------------------------------------------------------
// sets

async function checkItems(tx: Tx, tenantId: string, ids: string[]): Promise<void> {
  if (!ids.length) throw invalid('items');
  const found = await tx.disposition.findMany({
    where: { tenantId, id: { in: ids } },
    select: { enabled: true },
  });
  if (found.length !== ids.length) throw invalid('items');
  // a set Agents would see empty cannot close work
  if (!found.some((row) => row.enabled))
    throw new ConflictException({ code: 'SET_WOULD_BE_EMPTY', field: 'items' });
}

async function replaceItems(tx: Tx, tenantId: string, setId: string, ids: string[]): Promise<void> {
  await tx.dispositionSetItem.deleteMany({ where: { tenantId, setId } });
  await tx.dispositionSetItem.createMany({
    data: ids.map((dispositionId, position) => ({ tenantId, setId, dispositionId, position })),
  });
}

async function setView(tx: Tx, tenantId: string, setId: string): Promise<DispositionSetView> {
  const all = await readAll(tx, tenantId, true);
  const view = all.sets.find((set) => set.id === setId);
  if (!view) throw new NotFoundException({ code: 'NOT_FOUND' });
  return view;
}

export async function createDispositionSet(
  database: PrismaClient,
  actor: DispositionActor,
  body: unknown,
  correlationId: string,
): Promise<DispositionSetView> {
  const input = objectBody(body, ['name', 'items']);
  const name = text(input.name, 'name');
  const items = idList(input.items, 'items');
  return write(database, actor, async (tx) => {
    if (
      (await tx.dispositionSet.count({ where: { tenantId: actor.tenantId } })) >=
      DISPOSITION_LIMITS.sets
    )
      throw new UnprocessableEntityException({ code: 'LIMIT_REACHED' });
    await checkItems(tx, actor.tenantId, items);
    await nameFree(tx, actor.tenantId, name, null);
    const set = await tx.dispositionSet.create({ data: { tenantId: actor.tenantId, name } });
    await replaceItems(tx, actor.tenantId, set.id, items);
    await audit(tx, actor, correlationId, 'SET_CREATED', set.id, null, { name, items });
    return setView(tx, actor.tenantId, set.id);
  });
}

export async function updateDispositionSet(
  database: PrismaClient,
  actor: DispositionActor,
  id: string,
  body: unknown,
  correlationId: string,
): Promise<DispositionSetView> {
  const setId = dispositionUuid(id, 'id');
  const input = objectBody(body, ['expectedUpdatedAt', 'name', 'items']);
  const expected = timestamp(input.expectedUpdatedAt, 'expectedUpdatedAt');
  const name = text(input.name, 'name');
  const items = idList(input.items, 'items');
  return write(database, actor, async (tx) => {
    const current = await tx.dispositionSet.findFirst({
      where: { tenantId: actor.tenantId, id: setId },
    });
    if (!current) throw new NotFoundException({ code: 'NOT_FOUND' });
    if (!sameInstant(current.updatedAt, expected)) throw stale();
    await checkItems(tx, actor.tenantId, items);
    await nameFree(tx, actor.tenantId, name, setId);
    // a queue's default must stay offered by the set the queue uses
    const bound = await tx.queueDispositionSettings.findMany({
      where: {
        tenantId: actor.tenantId,
        defaultDispositionId: { not: null },
        ...(current.isDefault ? { OR: [{ setId }, { setId: null }] } : { setId }),
      },
      select: { queueId: true, defaultDispositionId: true },
    });
    const orphaned = bound.filter((row) => !items.includes(row.defaultDispositionId!));
    if (orphaned.length)
      throw new ConflictException({
        code: 'DISPOSITION_IS_DEFAULT',
        field: 'items',
        queues: await queueRefs(
          tx,
          actor.tenantId,
          orphaned.map((row) => row.queueId),
        ),
      });
    const before = {
      name: current.name,
      items: (await setItems(tx, actor.tenantId)).get(setId) ?? [],
    };
    await tx.dispositionSet.update({ where: { id: setId }, data: { name, updatedAt: new Date() } });
    await replaceItems(tx, actor.tenantId, setId, items);
    await audit(tx, actor, correlationId, 'SET_UPDATED', setId, before, { name, items });
    return setView(tx, actor.tenantId, setId);
  });
}

export async function deleteDispositionSet(
  database: PrismaClient,
  actor: DispositionActor,
  id: string,
  correlationId: string,
): Promise<{ deleted: true }> {
  const setId = dispositionUuid(id, 'id');
  return write(database, actor, async (tx) => {
    const current = await tx.dispositionSet.findFirst({
      where: { tenantId: actor.tenantId, id: setId },
    });
    if (!current) throw new NotFoundException({ code: 'NOT_FOUND' });
    if (current.isDefault) throw new ConflictException({ code: 'DEFAULT_SET' });
    const bound = await tx.queueDispositionSettings.findMany({
      where: { tenantId: actor.tenantId, setId },
      select: { queueId: true },
    });
    if (bound.length)
      throw new ConflictException({
        code: 'SET_IN_USE',
        queues: await queueRefs(
          tx,
          actor.tenantId,
          bound.map((row) => row.queueId),
        ),
      });
    const items = (await setItems(tx, actor.tenantId)).get(setId) ?? [];
    await tx.dispositionSet.delete({ where: { id: setId } });
    await audit(
      tx,
      actor,
      correlationId,
      'SET_DELETED',
      setId,
      { name: current.name, items },
      null,
    );
    return { deleted: true };
  });
}

export async function makeDefaultDispositionSet(
  database: PrismaClient,
  actor: DispositionActor,
  id: string,
  correlationId: string,
): Promise<DispositionSetView> {
  const setId = dispositionUuid(id, 'id');
  return write(database, actor, async (tx) => {
    const target = await tx.dispositionSet.findFirst({
      where: { tenantId: actor.tenantId, id: setId },
    });
    if (!target) throw new NotFoundException({ code: 'NOT_FOUND' });
    if (target.isDefault) return setView(tx, actor.tenantId, setId);
    // queues without a binding switch to the new default: their default choice must be in it
    const items = (await setItems(tx, actor.tenantId)).get(setId) ?? [];
    const unbound = await tx.queueDispositionSettings.findMany({
      where: { tenantId: actor.tenantId, setId: null, defaultDispositionId: { not: null } },
      select: { queueId: true, defaultDispositionId: true },
    });
    const orphaned = unbound.filter((row) => !items.includes(row.defaultDispositionId!));
    if (orphaned.length)
      throw new ConflictException({
        code: 'DISPOSITION_IS_DEFAULT',
        queues: await queueRefs(
          tx,
          actor.tenantId,
          orphaned.map((row) => row.queueId),
        ),
      });
    const previous = await tx.dispositionSet.findFirst({
      where: { tenantId: actor.tenantId, isDefault: true },
      select: { id: true },
    });
    const now = new Date();
    if (previous)
      await tx.dispositionSet.update({
        where: { id: previous.id },
        data: { isDefault: false, updatedAt: now },
      });
    await tx.dispositionSet.update({
      where: { id: setId },
      data: { isDefault: true, updatedAt: now },
    });
    await audit(
      tx,
      actor,
      correlationId,
      'SET_MADE_DEFAULT',
      setId,
      { defaultSetId: previous?.id ?? null },
      { defaultSetId: setId },
    );
    return setView(tx, actor.tenantId, setId);
  });
}

// ---------------------------------------------------------------------------------------------
// queue binding

export async function saveQueueDispositions(
  database: PrismaClient,
  actor: DispositionActor,
  queueValue: string,
  body: unknown,
  correlationId: string,
): Promise<QueueBindingView> {
  const queueId = dispositionUuid(queueValue, 'queueId');
  const input = objectBody(body, [
    'expectedUpdatedAt',
    'setId',
    'required',
    'defaultDispositionId',
    'wrapupLimitSec',
    'noteTemplate',
  ]);
  const expected =
    input.expectedUpdatedAt === null
      ? null
      : timestamp(input.expectedUpdatedAt, 'expectedUpdatedAt');
  const setId = input.setId === null ? null : dispositionUuid(input.setId, 'setId');
  const required = bool(input.required, 'required');
  const defaultDispositionId =
    input.defaultDispositionId === null
      ? null
      : dispositionUuid(input.defaultDispositionId, 'defaultDispositionId');
  if (!required && !defaultDispositionId) throw invalid('defaultDispositionId');
  // a client from before AM2.2 sends neither: what is stored stays
  const sentLimit = wrapupLimit(input.wrapupLimitSec);
  const sentTemplate = noteTemplate(input.noteTemplate);
  return write(database, actor, async (tx) => {
    const queue = await tx.queue.findFirst({
      where: { tenantId: actor.tenantId, id: queueId },
      select: { id: true, name: true },
    });
    if (!queue) throw new NotFoundException({ code: 'NOT_FOUND' });
    const current = await tx.queueDispositionSettings.findUnique({ where: { queueId } });
    if (
      expected === null ? current !== null : !current || !sameInstant(current.updatedAt, expected)
    )
      throw stale();
    const effectiveSet = setId
      ? await tx.dispositionSet.findFirst({ where: { tenantId: actor.tenantId, id: setId } })
      : await tx.dispositionSet.findFirst({ where: { tenantId: actor.tenantId, isDefault: true } });
    if (!effectiveSet) throw invalid('setId');
    if (defaultDispositionId) {
      const offered = await tx.disposition.findFirst({
        where: { tenantId: actor.tenantId, id: defaultDispositionId, enabled: true },
        select: { id: true },
      });
      const inSet = await tx.dispositionSetItem.findFirst({
        where: {
          tenantId: actor.tenantId,
          setId: effectiveSet.id,
          dispositionId: defaultDispositionId,
        },
        select: { setId: true },
      });
      if (!offered || !inSet) throw invalid('defaultDispositionId');
    }
    const wrapupLimitSec = sentLimit === undefined ? (current?.wrapupLimitSec ?? null) : sentLimit;
    const template = sentTemplate === undefined ? (current?.noteTemplate ?? null) : sentTemplate;
    // work the limit closes is recorded with the default when the Agent chose nothing
    if (wrapupLimitSec !== null && !defaultDispositionId) throw invalid('defaultDispositionId');
    const data = {
      setId,
      required,
      defaultDispositionId,
      wrapupLimitSec,
      noteTemplate: template,
      updatedAt: new Date(),
    };
    const saved = current
      ? await tx.queueDispositionSettings.update({ where: { queueId }, data })
      : await tx.queueDispositionSettings.create({
          data: { queueId, tenantId: actor.tenantId, ...data },
        });
    const before = current
      ? {
          setId: current.setId,
          required: current.required,
          defaultDispositionId: current.defaultDispositionId,
          wrapupLimitSec: current.wrapupLimitSec,
          noteTemplate: current.noteTemplate,
        }
      : null;
    await audit(tx, actor, correlationId, 'QUEUE_BINDING_SAVED', queueId, before, {
      setId,
      required,
      defaultDispositionId,
      wrapupLimitSec,
      noteTemplate: template,
    });
    return {
      queueId,
      queueName: queue.name,
      setId: saved.setId,
      required: saved.required,
      defaultDispositionId: saved.defaultDispositionId,
      wrapupLimitSec: saved.wrapupLimitSec,
      noteTemplate: saved.noteTemplate,
      updatedAt: saved.updatedAt.toISOString(),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Agent side

/**
 * What the Agent may record for one piece of work: the enabled dispositions of the set its queue uses
 * (the tenant default when the queue has no binding or the work has no queue), in set order.
 * The caller has checked that the Agent owns the interaction.
 */
export async function dispositionChoices(
  tx: Tx,
  tenantId: string,
  queueId: string | null,
  /** `false` reads only what exists: a tenant never seeded gets an empty list */
  seed = true,
): Promise<AgentDispositionChoices> {
  if (seed) await ensureDefaultDispositions(tx, tenantId);
  const binding = queueId
    ? await tx.queueDispositionSettings.findFirst({ where: { tenantId, queueId } })
    : null;
  const set = binding?.setId
    ? await tx.dispositionSet.findFirst({
        where: { tenantId, id: binding.setId },
        select: { id: true },
      })
    : await tx.dispositionSet.findFirst({
        where: { tenantId, isDefault: true },
        select: { id: true },
      });
  const rows = set
    ? await tx.$queryRaw<
        {
          id: string;
          code: string;
          name_th: string;
          name_en: string;
          category: string | null;
          outcome_kind: string;
        }[]
      >(Prisma.sql`
        SELECT d.id, d.code, d.name_th, d.name_en, d.category, d.outcome_kind
        FROM disposition_set_items i
        JOIN dispositions d ON d.tenant_id = i.tenant_id AND d.id = i.disposition_id
        WHERE i.tenant_id = ${tenantId}::uuid AND i.set_id = ${set.id}::uuid AND d.enabled
        ORDER BY i.position`)
    : [];
  const dispositions = rows.map((row) => ({
    id: row.id,
    code: row.code,
    name: { th: row.name_th, en: row.name_en },
    category: row.category,
    outcomeKind: row.outcome_kind as OutcomeKind,
  }));
  const defaultId =
    binding?.defaultDispositionId &&
    dispositions.some((item) => item.id === binding.defaultDispositionId)
      ? binding.defaultDispositionId
      : null;
  return {
    // an optional choice whose default is no longer offered falls back to a required choice
    required: binding ? binding.required || defaultId === null : true,
    defaultDispositionId: defaultId,
    dispositions,
  };
}

/**
 * AM2.2: when the limit of its queue closes this call; `null` = never. Calls that ended before an Admin
 * last saved the queue keep no limit: the Agent recording one was not told about it.
 */
export async function wrapupClosesAt(
  tx: Tx,
  tenantId: string,
  interaction: { channel: string; queueId: string | null; endedAt: Date | null },
): Promise<Date | null> {
  if (interaction.channel !== 'VOICE' || !interaction.queueId || !interaction.endedAt) return null;
  const settings = await tx.queueDispositionSettings.findFirst({
    where: { tenantId, queueId: interaction.queueId },
    select: { wrapupLimitSec: true, updatedAt: true },
  });
  return settings?.wrapupLimitSec && interaction.endedAt >= settings.updatedAt
    ? new Date(interaction.endedAt.getTime() + settings.wrapupLimitSec * 1000)
    : null;
}

export async function readAgentDispositionChoices(
  database: PrismaClient,
  actor: DispositionActor,
  interactionValue: string,
): Promise<AgentDispositionChoices & { afterWork: AgentAfterWork }> {
  const interactionId = dispositionUuid(interactionValue, 'interactionId');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if (!(await findActiveAgent(tx, actor)))
      throw new ForbiddenException({ code: 'AGENT_REQUIRED' });
    const interaction = await tx.interaction.findFirst({
      where: { id: interactionId, tenantId: actor.tenantId, agentId: actor.userId },
      select: { queueId: true, state: true, channel: true, endedAt: true },
    });
    if (!interaction) throw new NotFoundException({ code: 'INTERACTION_NOT_FOUND' });
    const choices = await dispositionChoices(tx, actor.tenantId, interaction.queueId);
    const settings = interaction.queueId
      ? await tx.queueDispositionSettings.findFirst({
          where: { tenantId: actor.tenantId, queueId: interaction.queueId },
          select: { noteTemplate: true },
        })
      : null;
    const closesAt =
      interaction.state === 'WRAPUP' ? await wrapupClosesAt(tx, actor.tenantId, interaction) : null;
    return {
      ...choices,
      afterWork: {
        noteTemplate: settings?.noteTemplate ?? null,
        // seconds left, not a time: the clock of the Agent's computer may be wrong
        closesInSec: closesAt
          ? Math.max(0, Math.ceil((closesAt.getTime() - Date.now()) / 1000))
          : null,
      },
    };
  });
}
