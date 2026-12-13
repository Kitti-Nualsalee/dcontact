/**
 * #1214: an in-memory stand-in for `/api/v1/business-hours`, for browser tests and local previews.
 * It keeps the rules a screen depends on (unique names, a copy that is out of date, what is in use,
 * the limits); the real rules and tenant isolation are tested against the API itself.
 */
import type {
  BusinessHoursList,
  Closure,
  ClosureInput,
  ClosureSet,
  Schedule,
  ScheduleInput,
} from '../../src/business-hours/api';

export interface MockState {
  canEdit: boolean;
  schedules: Schedule[];
  closureSets: ClosureSet[];
  limits?: BusinessHoursList['limits'];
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

const LIMITS = { schedules: 50, closureSets: 20, closuresPerSet: 200, windowsPerSchedule: 42 };
const BASE = '/api/v1/business-hours';

const WEEKDAYS = [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' }));

/** Monday 14 December 2026, 10:00 in Bangkok: the office is open and closes at 18:00 */
export const MOCK_NOW = '2026-12-14T03:00:00.000Z';

export function sampleState(): MockState {
  const holidays: ClosureSet = {
    id: '00000000-0000-4000-8000-0000000000c1',
    name: 'วันหยุดประจำปี', // allow-thai: test data shown on a Thai screen
    updatedAt: '2026-12-01T02:00:00.000Z',
    closures: [
      closure('1', 'วันรัฐธรรมนูญ', '2026-12-10', '2026-12-10', true), // allow-thai: test data
      closure('2', 'วันสิ้นปีและวันขึ้นปีใหม่', '2026-12-31', '2027-01-01', true), // allow-thai: test data
      {
        ...closure('3', 'ปิดครึ่งวัน งานเลี้ยงบริษัท', '2026-12-24', '2026-12-24', false), // allow-thai: test data
        startTime: '12:00',
        endTime: '24:00',
      },
    ],
    usedBy: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'สำนักงานใหญ่' }], // allow-thai: test data
  };
  return {
    canEdit: true,
    closureSets: [
      holidays,
      {
        id: '00000000-0000-4000-8000-0000000000c2',
        name: 'Branch closures',
        updatedAt: '2026-12-01T02:00:00.000Z',
        closures: [],
        usedBy: [],
      },
    ],
    schedules: [
      {
        id: '00000000-0000-4000-8000-0000000000a1',
        name: 'สำนักงานใหญ่', // allow-thai: test data shown on a Thai screen
        timezone: 'Asia/Bangkok',
        weekly: [...WEEKDAYS, { day: 6, open: '09:00', close: '12:00' }],
        status: 'ACTIVE',
        closureSetId: holidays.id,
        updatedAt: '2026-12-01T03:00:00.000Z',
        usedBy: [{ id: '00000000-0000-4000-8000-0000000000f1', name: 'Web chat entry' }],
        open: true,
        changesAt: '2026-12-14T11:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-0000000000a2',
        name: 'Night desk',
        timezone: 'Asia/Bangkok',
        weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '22:00', close: '06:00' })),
        status: 'DRAFT',
        closureSetId: null,
        updatedAt: '2026-12-02T03:00:00.000Z',
        usedBy: [],
        open: false,
        changesAt: '2026-12-14T15:00:00.000Z',
      },
    ],
  };
}

function closure(
  suffix: string,
  name: string,
  startDate: string,
  endDate: string,
  recursYearly: boolean,
): Closure {
  return {
    id: `00000000-0000-4000-8000-00000000d00${suffix}`,
    name,
    startDate,
    endDate,
    startTime: null,
    endTime: null,
    recursYearly,
  };
}

const fail = (status: number, code: string, field?: string): MockAnswer => ({
  status,
  json: { code, ...(field ? { field } : {}) },
});

export function createBusinessHoursMock(state: MockState) {
  const writes: MockWrite[] = [];
  let sequence = 0;
  const nextId = () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`;
  const stamp = () => new Date(Date.parse('2026-12-14T03:00:00.000Z') + sequence * 1000);
  const limits = () => state.limits ?? LIMITS;
  // as in the database: closure set names ignore case, schedule names (an older table) match exactly
  const taken = (
    list: { id: string; name: string }[],
    name: string,
    except?: string,
    ignoreCase = true,
  ) => {
    const key = (value: string) => (ignoreCase ? value.trim().toLowerCase() : value.trim());
    return list.some((item) => item.id !== except && key(item.name) === key(name));
  };
  // a set knows the schedules that observe it
  const link = () => {
    for (const set of state.closureSets)
      set.usedBy = state.schedules
        .filter((schedule) => schedule.closureSetId === set.id)
        .map(({ id, name }) => ({ id, name }));
  };

  function handle(method: string, pathname: string, body: unknown): MockAnswer {
    const path = pathname.slice(pathname.indexOf(BASE) + BASE.length).replace(/\/$/, '');
    if (method === 'GET' && path === '') {
      link();
      const list: BusinessHoursList = {
        canEdit: state.canEdit,
        defaultTimezone: 'Asia/Bangkok',
        limits: limits(),
        schedules: [...state.schedules].sort((a, b) => a.name.localeCompare(b.name)),
        closureSets: [...state.closureSets].sort((a, b) => a.name.localeCompare(b.name)),
      };
      return { status: 200, json: list };
    }
    writes.push({ method, path, body });
    if (!state.canEdit) return fail(403, 'FORBIDDEN');
    const input = (body ?? {}) as Record<string, unknown>;
    const expected = input.expectedUpdatedAt as string | undefined;
    const [, first, second] = path.split('/');

    if (first === 'closure-sets') {
      const set = state.closureSets.find((item) => item.id === second);
      if (method === 'POST') {
        if (state.closureSets.length >= limits().closureSets) return fail(409, 'LIMIT_REACHED');
        if (taken(state.closureSets, String(input.name))) return fail(409, 'NAME_TAKEN');
        const created: ClosureSet = {
          id: nextId(),
          name: String(input.name),
          updatedAt: stamp().toISOString(),
          closures: withIds(input.closures as ClosureInput[]),
          usedBy: [],
        };
        state.closureSets.push(created);
        return { status: 201, json: { id: created.id, updatedAt: created.updatedAt } };
      }
      if (!set) return fail(404, 'NOT_FOUND');
      if (expected !== undefined && expected !== set.updatedAt)
        return fail(409, 'REVISION_CONFLICT');
      if (method === 'PUT') {
        if (taken(state.closureSets, String(input.name), set.id)) return fail(409, 'NAME_TAKEN');
        sequence += 1;
        Object.assign(set, {
          name: String(input.name),
          closures: withIds(input.closures as ClosureInput[]),
          updatedAt: stamp().toISOString(),
        });
        return { status: 200, json: { id: set.id, updatedAt: set.updatedAt } };
      }
      link();
      if (set.usedBy.length) return fail(409, 'IN_USE');
      state.closureSets.splice(state.closureSets.indexOf(set), 1);
      return { status: 200, json: { id: set.id } };
    }

    const schedule = state.schedules.find((item) => item.id === first);
    if (method === 'POST') {
      const create = input as unknown as ScheduleInput;
      if (state.schedules.length >= limits().schedules) return fail(409, 'LIMIT_REACHED');
      if (taken(state.schedules, create.name, undefined, false)) return fail(409, 'NAME_TAKEN');
      const created: Schedule = {
        id: nextId(),
        name: create.name,
        timezone: create.timezone,
        weekly: create.weekly,
        status: create.status ?? 'DRAFT',
        closureSetId: create.closureSetId ?? null,
        updatedAt: stamp().toISOString(),
        usedBy: [],
        open: false,
        changesAt: null,
      };
      state.schedules.push(created);
      return { status: 201, json: { id: created.id, updatedAt: created.updatedAt } };
    }
    if (!schedule) return fail(404, 'NOT_FOUND');
    if (expected !== undefined && expected !== schedule.updatedAt)
      return fail(409, 'REVISION_CONFLICT');
    if (method === 'PUT') {
      const save = input as unknown as ScheduleInput;
      if (save.name !== undefined && taken(state.schedules, save.name, schedule.id, false))
        return fail(409, 'NAME_TAKEN');
      if (save.status === 'DRAFT' && schedule.usedBy.length)
        return fail(400, 'VALIDATION_FAILED', 'status');
      sequence += 1;
      Object.assign(schedule, {
        name: save.name ?? schedule.name,
        timezone: save.timezone,
        weekly: save.weekly,
        status: save.status,
        ...(save.closureSetId !== undefined ? { closureSetId: save.closureSetId } : {}),
        updatedAt: stamp().toISOString(),
      });
      return { status: 200, json: { id: schedule.id, updatedAt: schedule.updatedAt } };
    }
    if (schedule.usedBy.length) return fail(409, 'IN_USE');
    state.schedules.splice(state.schedules.indexOf(schedule), 1);
    return { status: 200, json: { id: schedule.id } };
  }

  function withIds(closures: ClosureInput[] = []): Closure[] {
    return closures.map((item) => ({ ...item, id: nextId() }));
  }

  return { handle, writes, state };
}
