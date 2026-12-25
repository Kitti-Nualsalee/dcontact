/** #1372 6f in-memory data tables for the review harness (`?view=flows&section=data-tables`). */
import { dataTableKey } from '@d-contact/flow-engine';
import { FlowApiError } from './api.js';
import type { DataTableApi, DataTableDetail } from './data-tables-api.js';

const idOf = (n: number) => `88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
/** the branches table the sample flows may look up */
export const TABLE_BRANCHES = idOf(1);

export function createFakeDataTableApi(canEdit: boolean): DataTableApi & {
  snapshot(): DataTableDetail[];
} {
  const at = '2026-12-24T09:00:00.000Z';
  const tables: DataTableDetail[] = [
    {
      id: TABLE_BRANCHES,
      name: 'Branches',
      description: 'Opening hours and phone of each branch',
      columns: [
        { key: 'hours', label: 'Opening hours', type: 'string' },
        { key: 'staffed', label: 'Staffed', type: 'boolean' },
        { key: 'seats', type: 'number' },
      ],
      rows: [
        ['BKK', '08:00-20:00', true, 12],
        ['CNX', '09:00-18:00', true, 4],
        ['HKT', null, false, 0],
      ],
      rowCount: 3,
      revision: 1,
      updatedAt: at,
      usedBy: [],
    },
  ];
  let next = 2;
  const fail = (status: number, code: string, field?: string): never => {
    throw new FlowApiError(status, code, field);
  };
  const run = <T>(work: () => T) =>
    new Promise<T>((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(structuredClone(work()));
        } catch (error) {
          reject(error);
        }
      }, 150),
    );
  const find = (id: string) => tables.find((table) => table.id === id) ?? fail(404, 'NOT_FOUND');
  const requireEdit = () => (canEdit ? undefined : fail(403, 'FORBIDDEN'));
  const taken = (name: string, id?: string) =>
    tables.some(
      (table) => table.id !== id && table.name.trim().toLowerCase() === name.trim().toLowerCase(),
    );
  const keysUnique = (rows: DataTableDetail['rows']) => {
    const seen = new Set<string>();
    rows.forEach((row, index) => {
      const key = dataTableKey(row[0]);
      if (!key || seen.has(key)) fail(400, 'VALIDATION_FAILED', `rows.${index}.key`);
      seen.add(key);
    });
  };
  return {
    snapshot: () => structuredClone(tables),
    list: () =>
      run(() => ({ canEdit, tables: tables.map(({ rows: _rows, ...summary }) => summary) })),
    detail: (id) => run(() => find(id)),
    create: (body) =>
      run(() => {
        requireEdit();
        if (taken(body.name)) fail(409, 'NAME_TAKEN', 'name');
        keysUnique(body.rows);
        const table: DataTableDetail = {
          ...body,
          id: idOf(next++),
          rowCount: body.rows.length,
          revision: 1,
          updatedAt: new Date().toISOString(),
          usedBy: [],
        };
        tables.push(table);
        return table;
      }),
    update: (id, { expectedRevision, ...body }) =>
      run(() => {
        requireEdit();
        const table = find(id);
        if (table.revision !== expectedRevision) fail(409, 'REVISION_CONFLICT');
        if (taken(body.name, id)) fail(409, 'NAME_TAKEN', 'name');
        keysUnique(body.rows);
        Object.assign(table, body, {
          rowCount: body.rows.length,
          revision: table.revision + 1,
          updatedAt: new Date().toISOString(),
        });
        return table;
      }),
    remove: (id) =>
      run(() => {
        requireEdit();
        const table = find(id);
        if (table.usedBy.length) fail(409, 'IN_USE');
        tables.splice(tables.indexOf(table), 1);
        return { id };
      }),
  };
}
