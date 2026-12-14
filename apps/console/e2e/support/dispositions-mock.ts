/**
 * AM3: an in-memory stand-in for `/api/v1/dispositions`, for browser tests and local previews.
 * It keeps the rules a screen depends on (unique codes and names, a copy that is out of date, a default that
 * blocks disabling, a set that queues use); the real rules and tenant isolation are tested against the API itself.
 */
import type {
  DispositionSetView,
  DispositionView,
  DispositionsList,
  QueueBindingView,
} from '../../src/dispositions/api';

export interface MockState {
  canEdit: boolean;
  dispositions: DispositionView[];
  /** `queues` of a set is derived from the bindings, so it is not kept here */
  sets: Omit<DispositionSetView, 'queues'>[];
  queues: QueueBindingView[];
}

export interface MockWrite {
  method: string;
  path: string;
  body: unknown;
}

export interface MockAnswer {
  status: number;
  json: unknown;
}

const LIMITS = { dispositions: 200, sets: 50, itemsPerSet: 50 };
const BASE = '/api/v1/dispositions';
const STAMP = '2026-12-14T03:00:00.000Z';

export const IDS = {
  resolved: '00000000-0000-4000-8000-0000000000d1',
  followUp: '00000000-0000-4000-8000-0000000000d2',
  retired: '00000000-0000-4000-8000-0000000000d3',
  standard: '00000000-0000-4000-8000-0000000000e1',
  sales: '00000000-0000-4000-8000-0000000000e2',
  support: '00000000-0000-4000-8000-0000000000f1',
  salesLine: '00000000-0000-4000-8000-0000000000f2',
};

export function sampleState(): MockState {
  const view = (
    id: string,
    code: string,
    nameEn: string,
    extra: Partial<DispositionView> = {},
  ): DispositionView => ({
    id,
    code,
    nameTh: `${nameEn} (TH)`,
    nameEn,
    category: null,
    outcomeKind: 'CUSTOMER_ASSISTED',
    enabled: true,
    updatedAt: STAMP,
    ...extra,
  });
  return {
    canEdit: true,
    dispositions: [
      view(IDS.resolved, 'CUSTOMER_ASSISTED', 'Customer assisted'),
      view(IDS.followUp, 'FOLLOW_UP_REQUIRED', 'Follow-up required', {
        outcomeKind: 'FOLLOW_UP_REQUIRED',
      }),
      view(IDS.retired, 'OLD_PROMO', 'Old promotion', { category: 'Sales', enabled: false }),
    ],
    sets: [
      {
        id: IDS.standard,
        name: 'Standard',
        isDefault: true,
        items: [IDS.resolved, IDS.followUp],
        updatedAt: STAMP,
      },
      {
        id: IDS.sales,
        name: 'Sales results',
        isDefault: false,
        items: [IDS.resolved, IDS.retired],
        updatedAt: STAMP,
      },
    ],
    queues: [
      {
        queueId: IDS.support,
        queueName: 'Support',
        setId: null,
        required: false,
        defaultDispositionId: IDS.resolved,
        updatedAt: STAMP,
      },
      {
        queueId: IDS.salesLine,
        queueName: 'Sales line',
        setId: IDS.sales,
        required: true,
        defaultDispositionId: null,
        updatedAt: null,
      },
    ],
  };
}

const fail = (status: number, body: Record<string, unknown>): MockAnswer => ({
  status,
  json: body,
});

export function createDispositionsMock(state: MockState) {
  const writes: MockWrite[] = [];
  let sequence = 0;
  const nextId = () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`;
  const stamp = () => new Date(Date.parse(STAMP) + (sequence += 1) * 1000).toISOString();

  const setView = (set: MockState['sets'][number]): DispositionSetView => ({
    ...set,
    queues: state.queues
      .filter((queue) => queue.setId === set.id)
      .map((queue) => ({ id: queue.queueId, name: queue.queueName })),
  });
  /** the queues whose default is this disposition */
  const defaultOf = (dispositionId: string) =>
    state.queues
      .filter((queue) => queue.defaultDispositionId === dispositionId)
      .map((queue) => ({ id: queue.queueId, name: queue.queueName }));
  const sorted = () =>
    [...state.dispositions].sort((a, b) => {
      if (!a.category !== !b.category) return a.category ? 1 : -1;
      return (a.category ?? '').localeCompare(b.category ?? '') || a.nameEn.localeCompare(b.nameEn);
    });

  function handle(method: string, pathname: string, body: unknown): MockAnswer {
    const path = pathname.slice(pathname.indexOf(BASE) + BASE.length).replace(/\/$/, '');
    if (method === 'GET' && path === '') {
      const list: DispositionsList = {
        canEdit: state.canEdit,
        limits: LIMITS,
        dispositions: sorted(),
        sets: state.sets.map(setView),
        queues: state.queues,
      };
      return { status: 200, json: list };
    }
    writes.push({ method, path, body });
    if (!state.canEdit) return fail(403, { code: 'FORBIDDEN' });
    const input = (body ?? {}) as Record<string, any>;
    const [, first, second, third] = path.split('/');

    if (first === 'queues') {
      const queue = state.queues.find((entry) => entry.queueId === second);
      if (!queue) return fail(404, { code: 'NOT_FOUND' });
      if ((input.expectedUpdatedAt ?? null) !== queue.updatedAt)
        return fail(409, { code: 'STALE' });
      const set = input.setId
        ? state.sets.find((entry) => entry.id === input.setId)
        : state.sets.find((entry) => entry.isDefault);
      if (!set) return fail(400, { code: 'VALIDATION_FAILED', field: 'setId' });
      if (!input.required) {
        const chosen = state.dispositions.find((entry) => entry.id === input.defaultDispositionId);
        if (!chosen || !chosen.enabled || !set.items.includes(chosen.id))
          return fail(400, { code: 'VALIDATION_FAILED', field: 'defaultDispositionId' });
      }
      Object.assign(queue, {
        setId: input.setId ?? null,
        required: !!input.required,
        defaultDispositionId: input.defaultDispositionId ?? null,
        updatedAt: stamp(),
      });
      return { status: 200, json: queue };
    }

    if (first === 'sets') {
      const set = state.sets.find((entry) => entry.id === second);
      const nameTaken = (name: string, except?: string) =>
        state.sets.some(
          (entry) =>
            entry.id !== except && entry.name.toLowerCase() === String(name).trim().toLowerCase(),
        );
      const enabledIn = (items: string[]) =>
        items.some((id) => state.dispositions.find((entry) => entry.id === id)?.enabled);
      const itemsOk = (items: unknown) =>
        Array.isArray(items) &&
        items.length > 0 &&
        new Set(items).size === items.length &&
        items.every((id) => state.dispositions.some((entry) => entry.id === id));
      if (method === 'POST' && !second) {
        if (state.sets.length >= LIMITS.sets) return fail(422, { code: 'LIMIT_REACHED' });
        if (!itemsOk(input.items)) return fail(400, { code: 'VALIDATION_FAILED', field: 'items' });
        if (nameTaken(input.name)) return fail(409, { code: 'NAME_TAKEN', field: 'name' });
        if (!enabledIn(input.items))
          return fail(409, { code: 'SET_WOULD_BE_EMPTY', field: 'items' });
        const created = {
          id: nextId(),
          name: String(input.name),
          isDefault: false,
          items: input.items as string[],
          updatedAt: stamp(),
        };
        state.sets.push(created);
        return { status: 201, json: setView(created) };
      }
      if (!set) return fail(404, { code: 'NOT_FOUND' });
      if (method === 'POST' && third === 'default') {
        for (const entry of state.sets) entry.isDefault = entry.id === set.id;
        return { status: 200, json: setView(set) };
      }
      if (method === 'DELETE') {
        if (set.isDefault) return fail(409, { code: 'DEFAULT_SET' });
        const bound = setView(set).queues;
        if (bound.length) return fail(409, { code: 'SET_IN_USE', queues: bound });
        state.sets.splice(state.sets.indexOf(set), 1);
        return { status: 200, json: { deleted: true } };
      }
      if (input.expectedUpdatedAt !== set.updatedAt) return fail(409, { code: 'STALE' });
      if (!itemsOk(input.items)) return fail(400, { code: 'VALIDATION_FAILED', field: 'items' });
      if (nameTaken(input.name, set.id)) return fail(409, { code: 'NAME_TAKEN', field: 'name' });
      if (!enabledIn(input.items)) return fail(409, { code: 'SET_WOULD_BE_EMPTY', field: 'items' });
      const blocked = state.queues.filter(
        (queue) =>
          queue.defaultDispositionId &&
          (queue.setId === set.id || (queue.setId === null && set.isDefault)) &&
          !input.items.includes(queue.defaultDispositionId),
      );
      if (blocked.length)
        return fail(409, {
          code: 'DISPOSITION_IS_DEFAULT',
          field: 'items',
          queues: blocked.map((queue) => ({ id: queue.queueId, name: queue.queueName })),
        });
      Object.assign(set, { name: String(input.name), items: input.items, updatedAt: stamp() });
      return { status: 200, json: setView(set) };
    }

    if (method === 'POST') {
      if (state.dispositions.length >= LIMITS.dispositions)
        return fail(422, { code: 'LIMIT_REACHED' });
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(String(input.code)))
        return fail(400, { code: 'VALIDATION_FAILED', field: 'code' });
      if (state.dispositions.some((entry) => entry.code === input.code))
        return fail(409, { code: 'CODE_TAKEN', field: 'code' });
      const created: DispositionView = {
        id: nextId(),
        code: input.code,
        nameTh: input.nameTh,
        nameEn: input.nameEn,
        category: input.category ?? null,
        outcomeKind: input.outcomeKind,
        enabled: true,
        updatedAt: stamp(),
      };
      state.dispositions.push(created);
      return { status: 201, json: created };
    }
    const item = state.dispositions.find((entry) => entry.id === first);
    if (!item) return fail(404, { code: 'NOT_FOUND' });
    if (input.expectedUpdatedAt !== item.updatedAt) return fail(409, { code: 'STALE' });
    if (!input.enabled && item.enabled) {
      const queues = defaultOf(item.id);
      if (queues.length) return fail(409, { code: 'DISPOSITION_IS_DEFAULT', queues });
      const emptied = state.sets
        .filter(
          (set) =>
            set.items.includes(item.id) &&
            !set.items.some(
              (id) =>
                id !== item.id && state.dispositions.find((entry) => entry.id === id)?.enabled,
            ),
        )
        .map((set) => ({ id: set.id, name: set.name }));
      if (emptied.length) return fail(409, { code: 'SET_WOULD_BE_EMPTY', sets: emptied });
    }
    Object.assign(item, {
      nameTh: input.nameTh,
      nameEn: input.nameEn,
      category: input.category ?? null,
      outcomeKind: input.outcomeKind,
      enabled: !!input.enabled,
      updatedAt: stamp(),
    });
    return { status: 200, json: item };
  }

  return { handle, writes, state };
}
