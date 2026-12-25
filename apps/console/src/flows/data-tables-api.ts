/** #1372 6f client of `/api/v1/flow-data-tables`. Errors are a closed code, like the rest of the Flow API. */
import type { DataTableColumn, FlowScalar } from '@d-contact/flow-engine';

export interface DataTableSummary {
  id: string;
  name: string;
  description: string;
  columns: DataTableColumn[];
  rowCount: number;
  revision: number;
  updatedAt: string;
  /** flows whose published version looks it up */
  usedBy: { id: string; name: string }[];
}

export interface DataTableDetail extends DataTableSummary {
  /** [key, value...] in the order of `columns` */
  rows: FlowScalar[][];
}

export interface DataTableInput {
  name: string;
  description: string;
  columns: DataTableColumn[];
  rows: FlowScalar[][];
}

export interface DataTableApi {
  list(): Promise<{ canEdit: boolean; tables: DataTableSummary[] }>;
  detail(id: string): Promise<DataTableDetail>;
  create(body: DataTableInput): Promise<DataTableDetail>;
  update(id: string, body: DataTableInput & { expectedRevision: number }): Promise<DataTableDetail>;
  remove(id: string): Promise<{ id: string }>;
}

/** `send` adds the base URL and the token, and throws a FlowApiError for a refused request. */
export function createDataTableApi(
  send: (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: object,
  ) => Promise<Response>,
): DataTableApi {
  const at = (id: string) => `/flow-data-tables/${encodeURIComponent(id)}`;
  const json = async <T>(response: Promise<Response>) => (await (await response).json()) as T;
  return {
    list: () => json(send('GET', '/flow-data-tables')),
    detail: (id) => json(send('GET', at(id))),
    create: (body) => json(send('POST', '/flow-data-tables', body)),
    update: (id, body) => json(send('PUT', at(id), body)),
    remove: (id) => json(send('DELETE', at(id))),
  };
}
