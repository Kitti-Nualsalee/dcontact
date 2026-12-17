import type { ConfigHistoryApi, HistoryFilter, HistoryItem } from './api.js';

/** a file larger than this is not opened by hand; the filter narrows it */
export const EXPORT_MAX_ROWS = 5_000;
const EXPORT_PAGE = 200;

/** the dates of the filter are days of this computer; the last day is included */
export function dayWindow(from: string, to: string): Pick<HistoryFilter, 'from' | 'to'> | null {
  const day = (value: string, add = 0) => {
    const [year, month, date] = value.split('-').map(Number);
    return new Date(year!, month! - 1, date! + add);
  };
  const start = from ? day(from) : undefined;
  const end = to ? day(to, 1) : undefined;
  if ([start, end].some((date) => date && !Number.isFinite(+date))) return null;
  if (start && end && start >= end) return null;
  return {
    ...(start ? { from: start.toISOString() } : {}),
    ...(end ? { to: end.toISOString() } : {}),
  };
}

/** reads every page of the same filter; changes made meanwhile are newer than the first page, so they stay out */
export async function collectForExport(
  api: ConfigHistoryApi,
  filter: HistoryFilter,
  signal?: AbortSignal,
  maxRows = EXPORT_MAX_ROWS,
): Promise<{ items: HistoryItem[]; truncated: boolean }> {
  const items: HistoryItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await api(
      { ...filter, limit: EXPORT_PAGE, ...(cursor ? { cursor } : {}) },
      signal,
    );
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && items.length < maxRows);
  return { items: items.slice(0, maxRows), truncated: Boolean(cursor) || items.length > maxRows };
}

/** a name an Admin typed must not run as a formula when the file is opened in a spreadsheet */
function csvCell(value: string): string {
  const safe = /^[\s]*[=+\-@]/.test(value) || /^[\t\r\n]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** with a byte order mark, so a spreadsheet reads Thai */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
