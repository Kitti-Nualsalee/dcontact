/**
 * #1372 6f what the data table editor works on: cells as typed text until saved, CSV in and out. A key is unique as a
 * LOOKUP step compares keys (`dataTableKey`), so " BKK" and "bkk" are the same row.
 */
import {
  FLOW_LIMITS,
  dataTableKey,
  type DataTableColumn,
  type DataTableColumnType,
  type FlowScalar,
} from '@d-contact/flow-engine';
import type { DataTableDetail, DataTableInput } from './data-tables-api.js';

export const COLUMN_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/;
export const COLUMN_TYPES: readonly DataTableColumnType[] = ['string', 'number', 'boolean'];

export interface DraftColumn {
  /** stays with the column while its key is edited */
  uid: string;
  key: string;
  label: string;
  type: DataTableColumnType;
}

export interface DraftRow {
  uid: string;
  /** the key first, then one cell per column, as typed */
  cells: string[];
}

export interface TableDraft {
  name: string;
  description: string;
  columns: DraftColumn[];
  rows: DraftRow[];
}

export type DraftProblem =
  | { kind: 'name' }
  | { kind: 'description' }
  | { kind: 'columnKey'; column: number }
  | { kind: 'columnDuplicate'; column: number }
  | { kind: 'columnLimit' }
  | { kind: 'rowLimit' }
  | { kind: 'keyEmpty'; row: number }
  | { kind: 'keyDuplicate'; row: number }
  | { kind: 'tooLong'; row: number; column: number }
  | { kind: 'number'; row: number; column: number }
  | { kind: 'boolean'; row: number; column: number }
  | { kind: 'tooLarge' };

let next = 0;
export const uid = () => `u${++next}`;

export function cellText(value: FlowScalar): string {
  return value === null ? '' : String(value);
}

export function draftOf(table?: DataTableDetail): TableDraft {
  return {
    name: table?.name ?? '',
    description: table?.description ?? '',
    columns: (table?.columns ?? []).map((column) => ({
      uid: uid(),
      key: column.key,
      label: column.label ?? '',
      type: column.type,
    })),
    rows: (table?.rows ?? []).map((row) => ({ uid: uid(), cells: row.map(cellText) })),
  };
}

const TRUE = new Set(['true', 'yes', 'y', '1']);
const FALSE = new Set(['false', 'no', 'n', '0']);

/** a typed cell as the value kept; undefined = not a value of the type */
export function parseCell(text: string, type: DataTableColumnType): FlowScalar | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (type === 'string') return text;
  if (type === 'number') {
    // commas only as thousands separators: "1,200" is 1200, "1,2" is not a number
    const plain = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed)
      ? trimmed.replace(/,/g, '')
      : trimmed;
    const value = plain ? Number(plain) : NaN;
    return Number.isFinite(value) ? value : undefined;
  }
  const word = trimmed.toLowerCase();
  return TRUE.has(word) ? true : FALSE.has(word) ? false : undefined;
}

const length = (text: string) => [...text].length;

/** the problems of a draft, in the order of the page; none = it can be saved */
export function problemsOf(draft: TableDraft): DraftProblem[] {
  const problems: DraftProblem[] = [];
  if (!draft.name.trim() || length(draft.name.trim()) > 80) problems.push({ kind: 'name' });
  if (length(draft.description.trim()) > 500) problems.push({ kind: 'description' });
  if (draft.columns.length > FLOW_LIMITS.dataTableColumns) problems.push({ kind: 'columnLimit' });
  const keys = new Set<string>();
  draft.columns.forEach((column, index) => {
    if (!COLUMN_KEY.test(column.key) || column.key === 'key')
      problems.push({ kind: 'columnKey', column: index });
    else if (keys.has(column.key)) problems.push({ kind: 'columnDuplicate', column: index });
    keys.add(column.key);
  });
  if (draft.rows.length > FLOW_LIMITS.dataTableRows) problems.push({ kind: 'rowLimit' });
  const rowKeys = new Set<string>();
  draft.rows.forEach((row, index) => {
    const key = dataTableKey(row.cells[0]);
    if (!key) problems.push({ kind: 'keyEmpty', row: index });
    else if (rowKeys.has(key)) problems.push({ kind: 'keyDuplicate', row: index });
    else if (length(row.cells[0]!) > FLOW_LIMITS.dataTableValueLength)
      problems.push({ kind: 'tooLong', row: index, column: -1 });
    rowKeys.add(key);
    draft.columns.forEach((column, at) => {
      const text = row.cells[at + 1] ?? '';
      const value = parseCell(text, column.type);
      if (value === undefined)
        problems.push({
          kind: column.type === 'number' ? 'number' : 'boolean',
          row: index,
          column: at,
        });
      else if (typeof value === 'string' && length(value) > FLOW_LIMITS.dataTableValueLength)
        problems.push({ kind: 'tooLong', row: index, column: at });
    });
  });
  if (!problems.length) {
    const size = new TextEncoder().encode(JSON.stringify(inputOf(draft).rows)).length;
    if (size > FLOW_LIMITS.dataTableBytes) problems.push({ kind: 'tooLarge' });
  }
  return problems;
}

/** the body the API takes; call only when `problemsOf` found nothing */
export function inputOf(draft: TableDraft): DataTableInput {
  const columns: DataTableColumn[] = draft.columns.map((column) => ({
    key: column.key,
    type: column.type,
    ...(column.label.trim() ? { label: column.label.trim() } : {}),
  }));
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    columns,
    rows: draft.rows.map((row) => [
      row.cells[0]!.trim(),
      ...draft.columns.map((column, at) => parseCell(row.cells[at + 1] ?? '', column.type) ?? null),
    ]),
  };
}

/** a server refusal about one place (`rows.3.hours`, `columns.2.key`, `columns.hours`) as the cell it means */
export function placeOf(
  field: string | undefined,
  draft: TableDraft,
): { row?: number; column?: number } | null {
  if (!field) return null;
  const parts = field.split('.');
  if (parts[0] === 'rows' && parts[1] !== undefined) {
    const row = Number(parts[1]);
    const column =
      parts[2] === 'key' || parts[2] === undefined
        ? -1
        : draft.columns.findIndex((item) => item.key === parts[2]);
    return { row, column };
  }
  if (parts[0] === 'columns' && parts[1] !== undefined) {
    const index = /^\d+$/.test(parts[1])
      ? Number(parts[1])
      : draft.columns.findIndex((item) => item.key === parts[1]);
    return { column: index };
  }
  return null;
}

// --- CSV -------------------------------------------------------------------------------------

/**
 * a cell a spreadsheet would run as a formula (spaces before it too) is written with a leading quote, and so is a cell
 * that starts with a quote itself, so that reading back takes exactly one off and every value comes back as it was
 */
const formula = (text: string) => /^[\t\r]/.test(text) || /^[=+\-@]/.test(text.trimStart());
const quoted = (text: string) => formula(text) || text.startsWith("'");

function csvCell(text: string): string {
  const safe = quoted(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** the table as CSV: a `key` column then the columns by key; a byte order mark so spreadsheets read Thai */
export function toCsv(draft: TableDraft): string {
  const lines = [
    ['key', ...draft.columns.map((column) => column.key)],
    ...draft.rows.map((row) => [
      row.cells[0] ?? '',
      ...draft.columns.map((_, at) => row.cells[at + 1] ?? ''),
    ]),
  ];
  return `\ufeff${lines.map((line) => line.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export function parseCsv(text: string): string[][] {
  const source = text.replace(/^\ufeff/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += char;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  // blank lines carry nothing
  return rows.filter((line) => line.some((value) => value.trim() !== ''));
}

const unquote = (text: string) =>
  text.startsWith("'") && quoted(text.slice(1)) ? text.slice(1) : text;

export type CsvResult =
  | { ok: true; draft: TableDraft; added: string[] }
  | {
      ok: false;
      problem: 'empty' | 'noKey' | 'badHeader' | 'tooManyColumns' | 'tooManyRows';
      detail?: string;
    };

/**
 * rows of a CSV in place of the draft's rows. The first line names the columns: `key` and then column keys; a column
 * the table lacks is added as text. A cell is kept as typed and checked like a cell typed on the page.
 */
export function fromCsv(draft: TableDraft, text: string): CsvResult {
  const lines = parseCsv(text);
  const header = lines[0]?.map((name) => name.trim());
  if (!header) return { ok: false, problem: 'empty' };
  if (header[0]?.toLowerCase() !== 'key') return { ok: false, problem: 'noKey' };
  const columns = [...draft.columns];
  const added: string[] = [];
  const at: number[] = [];
  for (const name of header.slice(1)) {
    let index = columns.findIndex((column) => column.key === name);
    if (!COLUMN_KEY.test(name) || (index >= 0 && at.includes(index)))
      return { ok: false, problem: 'badHeader', detail: name };
    if (index < 0) {
      columns.push({ uid: uid(), key: name, label: '', type: 'string' });
      added.push(name);
      index = columns.length - 1;
    }
    at.push(index);
  }
  if (columns.length > FLOW_LIMITS.dataTableColumns)
    return { ok: false, problem: 'tooManyColumns' };
  if (lines.length - 1 > FLOW_LIMITS.dataTableRows) return { ok: false, problem: 'tooManyRows' };
  const rows = lines.slice(1).map((line) => {
    const cells = Array.from({ length: columns.length + 1 }, () => '');
    cells[0] = unquote(line[0] ?? '');
    at.forEach((index, i) => {
      cells[index + 1] = unquote(line[i + 1] ?? '');
    });
    return { uid: uid(), cells };
  });
  return { ok: true, draft: { ...draft, columns, rows }, added };
}

/** the draft with a column added, removed or moved; each row keeps its cells with their column */
export function addColumn(draft: TableDraft): TableDraft {
  return {
    ...draft,
    columns: [...draft.columns, { uid: uid(), key: '', label: '', type: 'string' }],
    rows: draft.rows.map((row) => ({ ...row, cells: [...row.cells, ''] })),
  };
}

export function removeColumn(draft: TableDraft, index: number): TableDraft {
  return {
    ...draft,
    columns: draft.columns.filter((_, at) => at !== index),
    rows: draft.rows.map((row) => ({
      ...row,
      cells: row.cells.filter((_, at) => at !== index + 1),
    })),
  };
}
