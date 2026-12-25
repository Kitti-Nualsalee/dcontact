/**
 * #1372 6f data tables flows look up: an Admin keeps the columns and rows, or brings them in from a CSV; a Supervisor
 * reads. A LOOKUP step finds a row by its key and copies columns into variables, so a change here applies to the next
 * lookup of every flow without publishing it again.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { FLOW_LIMITS, dataTableKey, type DataTableColumnType } from '@d-contact/flow-engine';
import {
  Button,
  Cell,
  Column,
  Dialog,
  FileTrigger,
  Row,
  SearchField,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import type { LeaveGuard } from './editor.js';
import { errorText, formatTime, type FlowT } from './labels.js';
import type { DataTableApi, DataTableDetail, DataTableSummary } from './data-tables-api.js';
import {
  COLUMN_TYPES,
  addColumn,
  draftOf,
  fromCsv,
  inputOf,
  placeOf,
  problemsOf,
  removeColumn,
  toCsv,
  uid,
  type DraftProblem,
  type TableDraft,
} from './data-tables-model.js';

const PAGE_SIZE = 50;
const TABLE_ERRORS = ['NAME_TAKEN', 'IN_USE', 'REVISION_CONFLICT'];

function tableError(t: FlowT, error: unknown): string {
  const code = (error as { code?: string } | undefined)?.code;
  const field = (error as { field?: string } | undefined)?.field;
  // the server refuses a table larger than it keeps, before or after reading it
  if ((error as { status?: number } | undefined)?.status === 413 || field === 'rows.size')
    return t('dataTables.problem.tooLarge');
  return code && TABLE_ERRORS.includes(code)
    ? t(`dataTables.error.${code}` as never)
    : errorText(t, error);
}

type ListState =
  | { status: 'loading' }
  | { status: 'error'; forbidden: boolean }
  | { status: 'ready'; canEdit: boolean; tables: DataTableSummary[] };

interface UsedLinks {
  flowHref: (flowId: string) => string;
  tableHref: (tableId: string) => string;
  onOpenFlow: (flowId: string) => void;
}

export function DataTablesPage({
  api,
  tableId,
  leaveGuard,
  onOpenTable,
  ...links
}: {
  api: DataTableApi;
  /** from the address: null = the list, `new` = a table not saved yet */
  tableId: string | null;
  leaveGuard: LeaveGuard;
  /** goes to a table (or back to the list), asking first when changes are not saved */
  onOpenTable: (tableId: string | null) => void;
} & UsedLinks) {
  const { t } = useTranslation('flows');
  const [state, setState] = useState<ListState>({ status: 'loading' });

  const load = useCallback(() => {
    api.list().then(
      (data) => setState({ status: 'ready', ...data }),
      (error) =>
        setState({ status: 'error', forbidden: (error as { status?: number }).status === 403 }),
    );
  }, [api]);
  // read on arrival, and again on the way back from a table
  const first = useRef(true);
  useEffect(() => {
    if (first.current || tableId === null) load();
    first.current = false;
  }, [load, tableId]);

  if (state.status === 'error' && state.forbidden)
    return (
      <section className="flows-notice" role="note">
        <h1 id="flows-page-title" tabIndex={-1}>
          {t('dataTables.forbiddenTitle')}
        </h1>
        <p>{t('dataTables.forbidden')}</p>
      </section>
    );
  if (tableId !== null) {
    // what the user may do comes with the list
    if (state.status === 'loading')
      return (
        <section className="flows-list" aria-busy>
          <div className="flows-skeleton" aria-label={t('dataTables.loading')}>
            {Array.from({ length: 6 }, (_, index) => (
              <span key={index} />
            ))}
          </div>
        </section>
      );
    return (
      <TableEditor
        key={tableId}
        api={api}
        tableId={tableId === 'new' ? null : tableId}
        canEdit={state.status === 'ready' && state.canEdit}
        links={links}
        leaveGuard={leaveGuard}
        onClose={() => onOpenTable(null)}
        onSaved={(id) => onOpenTable(id)}
      />
    );
  }
  return (
    <TableList
      state={state}
      links={links}
      onRetry={() => {
        setState({ status: 'loading' });
        load();
      }}
      onOpen={(id) => onOpenTable(id ?? 'new')}
    />
  );
}

function UsedBy({ flows, links }: { flows: { id: string; name: string }[]; links: UsedLinks }) {
  const { t } = useTranslation('flows');
  if (flows.length === 0) return <span className="flows-muted">{t('dataTables.unused')}</span>;
  return (
    <span className="flows-status">
      {flows.map((flow) => (
        <a
          key={flow.id}
          href={links.flowHref(flow.id)}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            links.onOpenFlow(flow.id);
          }}
        >
          {flow.name}
        </a>
      ))}
    </span>
  );
}

function TableList({
  state,
  links,
  onRetry,
  onOpen,
}: {
  state: ListState;
  links: UsedLinks;
  onRetry: () => void;
  onOpen: (id: string | null) => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const [query, setQuery] = useState('');
  const ready = state.status === 'ready' ? state : null;
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (ready?.tables ?? []).filter(
      (table) => !needle || table.name.toLocaleLowerCase().includes(needle),
    );
  }, [ready, query]);

  return (
    <section className="flows-list" aria-busy={state.status === 'loading'}>
      <header className="flows-head">
        <div>
          <h1 id="flows-page-title" tabIndex={-1}>
            {t('dataTables.title')}
          </h1>
          <p>{t('dataTables.subtitle')}</p>
        </div>
        {ready?.canEdit ? (
          <div className="flows-head-actions">
            <Button variant="primary" onPress={() => onOpen(null)}>
              {t('dataTables.add')}
            </Button>
          </div>
        ) : null}
      </header>
      {ready && !ready.canEdit ? (
        <p className="flows-banner" role="note">
          {t('dataTables.readOnly')}
        </p>
      ) : null}
      {state.status === 'error' ? (
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('dataTables.loadFailed')}</span>
          <Button size="sm" onPress={onRetry}>
            {t('error.retry')}
          </Button>
        </div>
      ) : null}
      {state.status === 'loading' || ready?.tables.length ? (
        <div className="flows-filters">
          <SearchField
            aria-label={t('dataTables.search')}
            placeholder={t('dataTables.search')}
            value={query}
            onChange={setQuery}
          />
          <span className="flows-count" role="status">
            {ready ? t('dataTables.count', { count: visible.length }) : null}
          </span>
        </div>
      ) : null}
      {state.status === 'loading' ? (
        <div className="flows-skeleton" aria-label={t('dataTables.loading')}>
          {Array.from({ length: 4 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      ) : null}
      {ready && ready.tables.length === 0 ? (
        <div className="flows-empty">
          <h2>{t('dataTables.empty.title')}</h2>
          <p>{t(ready.canEdit ? 'dataTables.empty.body' : 'dataTables.empty.readOnly')}</p>
          {ready.canEdit ? (
            <Button variant="primary" onPress={() => onOpen(null)}>
              {t('dataTables.add')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {ready && ready.tables.length > 0 ? (
        <Table
          aria-label={t('dataTables.title')}
          className="flows-table"
          onRowAction={(key) => onOpen(String(key))}
        >
          <TableHeader>
            <Column isRowHeader>{t('dataTables.col.name')}</Column>
            <Column>{t('dataTables.col.columns')}</Column>
            <Column>{t('dataTables.col.rows')}</Column>
            <Column>{t('dataTables.col.usedBy')}</Column>
            <Column>{t('dataTables.col.updated')}</Column>
          </TableHeader>
          <TableBody
            renderEmptyState={() => (
              <div className="flows-empty">
                <p>{t('dataTables.empty.filtered')}</p>
                <Button size="sm" onPress={() => setQuery('')}>
                  {t('list.empty.clear')}
                </Button>
              </div>
            )}
          >
            {visible.map((table) => (
              <Row key={table.id} id={table.id} textValue={table.name}>
                <Cell>
                  <a
                    className="flows-name"
                    href={links.tableHref(table.id)}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                      event.preventDefault();
                      onOpen(table.id);
                    }}
                  >
                    {table.name}
                  </a>
                  {table.description ? (
                    <span className="flows-description">{table.description}</span>
                  ) : null}
                </Cell>
                <Cell>
                  <span className="flows-numeric">{table.columns.length}</span>
                </Cell>
                <Cell>
                  <span className="flows-numeric">{table.rowCount}</span>
                </Cell>
                <Cell>
                  <UsedBy flows={table.usedBy} links={links} />
                </Cell>
                <Cell>
                  <time className="flows-nowrap" dateTime={table.updatedAt}>
                    {formatTime(table.updatedAt, i18n.language)}
                  </time>
                </Cell>
              </Row>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </section>
  );
}

type EditorState =
  | { status: 'loading' }
  | { status: 'error'; notFound: boolean }
  | { status: 'ready'; table: DataTableDetail | null };

function problemText(t: FlowT, problem: DraftProblem, draft: TableDraft): string {
  const column = (at: number) =>
    at < 0
      ? t('dataTables.keyColumn')
      : draft.columns[at]?.key || t('dataTables.columnFallback', { index: at + 1 });
  switch (problem.kind) {
    case 'name':
      return t('dataTables.problem.name');
    case 'description':
      return t('dataTables.problem.description');
    case 'columnKey':
      return t('dataTables.problem.columnKey', { index: problem.column + 1 });
    case 'columnDuplicate':
      return t('dataTables.problem.columnDuplicate', { name: draft.columns[problem.column]?.key });
    case 'columnLimit':
      return t('dataTables.problem.columnLimit', { count: FLOW_LIMITS.dataTableColumns });
    case 'rowLimit':
      return t('dataTables.problem.rowLimit', { count: FLOW_LIMITS.dataTableRows });
    case 'keyEmpty':
      return t('dataTables.problem.keyEmpty', { row: problem.row + 1 });
    case 'keyDuplicate':
      return t('dataTables.problem.keyDuplicate', {
        row: problem.row + 1,
        key: draft.rows[problem.row]?.cells[0]?.trim(),
      });
    case 'tooLong':
      return t('dataTables.problem.tooLong', {
        row: problem.row + 1,
        column: column(problem.column),
        count: FLOW_LIMITS.dataTableValueLength,
      });
    case 'number':
      return t('dataTables.problem.number', {
        row: problem.row + 1,
        column: column(problem.column),
      });
    case 'tooLarge':
      return t('dataTables.problem.tooLarge');
    case 'boolean':
      return t('dataTables.problem.boolean', {
        row: problem.row + 1,
        column: column(problem.column),
      });
  }
}

/** the short message beside the field a problem sits in */
function cellText(t: FlowT, problem: DraftProblem): string | null {
  switch (problem.kind) {
    case 'keyEmpty':
    case 'keyDuplicate':
    case 'number':
    case 'boolean':
      return t(`dataTables.cell.${problem.kind}`);
    case 'tooLong':
      return t('dataTables.cell.tooLong', { count: FLOW_LIMITS.dataTableValueLength });
    case 'columnKey':
      return t('dataTables.problem.columnKeyShort');
    case 'columnDuplicate':
      return t('dataTables.problem.columnDuplicate', { name: '' }).trim();
    default:
      return null;
  }
}

/** where a problem sits: `row` -1 = not a row, `column` -1 = the key */
function spotOf(problem: DraftProblem): { row: number; column: number } | null {
  if ('row' in problem)
    return { row: problem.row, column: 'column' in problem ? problem.column : -1 };
  if ('column' in problem) return { row: -1, column: problem.column };
  return null;
}

function TableEditor({
  api,
  tableId,
  canEdit,
  links,
  leaveGuard,
  onClose,
  onSaved,
}: {
  api: DataTableApi;
  tableId: string | null;
  canEdit: boolean;
  links: UsedLinks;
  leaveGuard: LeaveGuard;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const [state, setState] = useState<EditorState>(
    tableId ? { status: 'loading' } : { status: 'ready', table: null },
  );
  const [draft, setDraft] = useState<TableDraft>(() => draftOf());
  const [baseline, setBaseline] = useState(() => JSON.stringify(draftOf()));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<{ text: string; field?: string } | null>(null);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [dialog, setDialog] = useState<'delete' | 'conflict' | null>(null);
  const [pendingLeave, setPendingLeave] = useState<{ run: () => void } | null>(null);
  const [csvProblem, setCsvProblem] = useState<string | null>(null);
  const body = useRef<HTMLElement>(null);

  const adopt = useCallback((table: DataTableDetail | null) => {
    const next = draftOf(table ?? undefined);
    setDraft(next);
    setBaseline(
      JSON.stringify({ ...next, columns: next.columns.map(strip), rows: next.rows.map(stripRow) }),
    );
    setState({ status: 'ready', table });
    setAttempted(false);
    setFailure(null);
  }, []);
  const load = useCallback(() => {
    if (!tableId) return;
    setState({ status: 'loading' });
    api
      .detail(tableId)
      .then(adopt, (error) =>
        setState({ status: 'error', notFound: (error as { status?: number }).status === 404 }),
      );
  }, [api, tableId, adopt]);
  useEffect(load, [load]);
  useEffect(() => {
    requestAnimationFrame(() => document.getElementById('flows-page-title')?.focus());
  }, [state.status]);

  const dirty =
    JSON.stringify({
      ...draft,
      columns: draft.columns.map(strip),
      rows: draft.rows.map(stripRow),
    }) !== baseline;
  // the shell menu, the browser's back and the links of this page ask before the changes are lost
  useEffect(() => {
    if (!dirty || !canEdit) return;
    leaveGuard.current = (run) => setPendingLeave({ run });
    return () => {
      leaveGuard.current = null;
    };
  }, [dirty, canEdit, leaveGuard]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const problems = useMemo(() => problemsOf(draft), [draft]);
  const server = failure ? placeOf(failure.field, draft) : null;
  // each field that is wrong, with what to fix beside it (not by colour alone)
  const invalid = useMemo(() => {
    const spots = new Map<string, string>();
    if (attempted)
      for (const problem of problems) {
        const spot = spotOf(problem);
        const key = spot ? `${spot.row}:${spot.column}` : null;
        if (key && !spots.has(key))
          spots.set(key, cellText(t, problem) ?? problemText(t, problem, draft));
      }
    if (server && failure) spots.set(`${server.row ?? -1}:${server.column ?? -1}`, failure.text);
    return spots;
  }, [attempted, problems, server, failure, t, draft]);

  const readOnly = !canEdit;
  const table = state.status === 'ready' ? state.table : null;
  const needle = dataTableKey(query);
  const shown = useMemo(
    () =>
      draft.rows
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => !needle || dataTableKey(row.cells[0]).includes(needle)),
    [draft.rows, needle],
  );
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const slice = shown.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);

  const focusInvalid = () =>
    requestAnimationFrame(() =>
      body.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
    );
  const goTo = (spot: { row: number } | null) => {
    if (!spot || spot.row < 0) return focusInvalid();
    setQuery('');
    setPage(Math.floor(spot.row / PAGE_SIZE));
    focusInvalid();
  };

  const save = () => {
    if (saving || readOnly) return;
    setAttempted(true);
    setFailure(null);
    if (problems.length) {
      goTo(spotOf(problems[0]!));
      return;
    }
    setSaving(true);
    const input = inputOf(draft);
    const request = table
      ? api.update(table.id, { ...input, expectedRevision: table.revision })
      : api.create(input);
    request.then(
      (saved) => {
        setSaving(false);
        toastQueue.add(
          { title: t('dataTables.saved', { name: saved.name }), tone: 'success' },
          { timeout: 4000 },
        );
        adopt(saved);
        if (!table) {
          // saved: nothing to ask about on the way to its own address
          leaveGuard.current = null;
          onSaved(saved.id);
        }
      },
      (error) => {
        setSaving(false);
        const code = (error as { code?: string }).code;
        if (code === 'REVISION_CONFLICT') return setDialog('conflict');
        const field = (error as { field?: string }).field;
        setFailure({ text: tableError(t, error), field });
        const spot = placeOf(field, draft);
        goTo(spot?.row !== undefined ? { row: spot.row } : null);
      },
    );
  };

  const setCell = (index: number, at: number, text: string) =>
    setDraft((before) => ({
      ...before,
      rows: before.rows.map((row, i) =>
        i === index ? { ...row, cells: row.cells.map((cell, c) => (c === at ? text : cell)) } : row,
      ),
    }));
  const setColumn = (index: number, next: Partial<TableDraft['columns'][number]>) =>
    setDraft((before) => ({
      ...before,
      columns: before.columns.map((column, i) => (i === index ? { ...column, ...next } : column)),
    }));
  // focus moves to the next remove button (or the add button), not to the page, once the removal is drawn
  const refocus = useRef<{ selector: string; at: number; fallback: string } | null>(null);
  useEffect(() => {
    const target = refocus.current;
    if (!target) return;
    refocus.current = null;
    const buttons = Array.from(body.current?.querySelectorAll<HTMLElement>(target.selector) ?? []);
    (
      buttons[Math.min(target.at, buttons.length - 1)] ??
      body.current?.querySelector<HTMLElement>(`${target.fallback} button`)
    )?.focus();
  }, [draft]);
  const focusAfter = (selector: string, at: number, fallback: string) => {
    refocus.current = { selector, at, fallback };
  };
  const removeRowAt = (index: number, position: number) => {
    setDraft((before) => ({ ...before, rows: before.rows.filter((_, i) => i !== index) }));
    focusAfter('[data-row-remove] button', position, '[data-add-row]');
  };
  const removeColumnAt = (index: number) => {
    setDraft((before) => removeColumn(before, index));
    focusAfter('.flow-table-column > button:last-child', index, '[data-add-column]');
  };
  const addRow = () => {
    setAttempted(false);
    setDraft((before) => ({
      ...before,
      rows: [...before.rows, { uid: uid(), cells: Array(before.columns.length + 1).fill('') }],
    }));
    setQuery('');
    setPage(Math.floor(draft.rows.length / PAGE_SIZE));
    requestAnimationFrame(() =>
      body.current?.querySelector<HTMLElement>('[data-last-row] input')?.focus(),
    );
  };
  const importCsv = async (file: File) => {
    setCsvProblem(null);
    const result = fromCsv(draft, await file.text());
    if (!result.ok) {
      setCsvProblem(t(`dataTables.csv.${result.problem}` as never, { name: result.detail }));
      return;
    }
    setDraft(result.draft);
    setQuery('');
    setPage(0);
    setAttempted(true);
    toastQueue.add(
      {
        title: t('dataTables.csv.done', { count: result.draft.rows.length }),
        ...(result.added.length
          ? { description: t('dataTables.csv.added', { names: result.added.join(', ') }) }
          : {}),
        tone: 'success',
      },
      { timeout: 6000 },
    );
  };
  const exportCsv = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([toCsv(draft)], { type: 'text/csv;charset=utf-8' }));
    link.download = `${(draft.name.trim() || 'table').replace(/[\\/:*?"<>|]+/g, '_')}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const leave = () => (dirty && !readOnly ? setPendingLeave({ run: onClose }) : onClose());

  if (state.status === 'loading')
    return (
      <section className="flows-list" aria-busy>
        <div className="flows-skeleton" aria-label={t('dataTables.loading')}>
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      </section>
    );
  if (state.status === 'error')
    return (
      <section className="flows-list">
        <Button variant="ghost" size="sm" onPress={onClose}>
          {t('dataTables.back')}
        </Button>
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t(state.notFound ? 'dataTables.gone' : 'dataTables.loadFailed')}</span>
          {state.notFound ? null : (
            <Button size="sm" onPress={load}>
              {t('error.retry')}
            </Button>
          )}
        </div>
      </section>
    );

  const typeLabel = (type: DataTableColumnType) => t(`variables.type_${type}` as never);
  const atColumnLimit = draft.columns.length >= FLOW_LIMITS.dataTableColumns;
  const atRowLimit = draft.rows.length >= FLOW_LIMITS.dataTableRows;
  const columnLabel = (at: number) =>
    draft.columns[at]?.label ||
    draft.columns[at]?.key ||
    t('dataTables.columnFallback', { index: at + 1 });

  return (
    <section className="flows-list flow-table-editor" ref={body}>
      <div>
        <Button variant="ghost" size="sm" onPress={leave}>
          {t('dataTables.back')}
        </Button>
      </div>
      <header className="flows-head">
        <div>
          <h1 id="flows-page-title" tabIndex={-1}>
            {table ? table.name : t('dataTables.new')}
          </h1>
          {table ? (
            <p>{t('dataTables.updated', { time: formatTime(table.updatedAt, i18n.language) })}</p>
          ) : null}
        </div>
        <div className="flows-head-actions">
          <Button onPress={exportCsv} isDisabled={draft.columns.length === 0 && !draft.rows.length}>
            {t('dataTables.csv.export')}
          </Button>
          {readOnly ? null : (
            <FileTrigger
              acceptedFileTypes={['text/csv', '.csv']}
              onSelect={(files) => {
                const picked = files?.[0];
                if (picked) void importCsv(picked);
              }}
            >
              <Button>{t('dataTables.csv.import')}</Button>
            </FileTrigger>
          )}
        </div>
      </header>
      {readOnly ? (
        <p className="flows-banner" role="note">
          {t('dataTables.readOnly')}
        </p>
      ) : null}
      {table?.usedBy.length ? (
        <p className="flows-banner" role="note">
          {t('dataTables.liveNote')} <UsedBy flows={table.usedBy} links={links} />
        </p>
      ) : null}
      {csvProblem ? (
        <p className="flows-banner flows-banner-critical" role="alert">
          {csvProblem}
        </p>
      ) : null}

      <Part title={t('dataTables.details')}>
        <div className="flows-grid-2">
          <TextField
            label={t('dataTables.name')}
            value={draft.name}
            isReadOnly={readOnly}
            isRequired
            isInvalid={
              (attempted && problems.some((p) => p.kind === 'name')) || failure?.field === 'name'
            }
            errorMessage={failure?.field === 'name' ? failure.text : t('dataTables.problem.name')}
            onChange={(name) => setDraft((before) => ({ ...before, name }))}
          />
          <TextField
            label={t('dataTables.description')}
            value={draft.description}
            isReadOnly={readOnly}
            isInvalid={
              (attempted && problems.some((p) => p.kind === 'description')) ||
              failure?.field === 'description'
            }
            errorMessage={
              failure?.field === 'description' ? failure.text : t('dataTables.problem.description')
            }
            onChange={(description) => setDraft((before) => ({ ...before, description }))}
          />
        </div>
      </Part>

      <Part
        title={t('dataTables.columns')}
        help={readOnly ? undefined : t('dataTables.columnsHelp')}
      >
        {draft.columns.length === 0 ? (
          <p className="flows-muted">{t('dataTables.noColumns')}</p>
        ) : null}
        <ol className="flow-options">
          {draft.columns.map((column, index) => {
            const used = table?.usedBy.length ? t('dataTables.columnUsed') : undefined;
            return (
              <li key={column.uid} className="flow-option flow-table-column">
                <TextField
                  label={t('dataTables.columnKey')}
                  description={index === 0 && !readOnly ? t('dataTables.columnKeyHelp') : undefined}
                  value={column.key}
                  isReadOnly={readOnly}
                  isRequired
                  maxLength={40}
                  isInvalid={invalid.has(`-1:${index}`)}
                  errorMessage={invalid.get(`-1:${index}`)}
                  onChange={(key) => setColumn(index, { key })}
                />
                <TextField
                  label={t('dataTables.columnLabel')}
                  value={column.label}
                  isReadOnly={readOnly}
                  maxLength={80}
                  onChange={(label) => setColumn(index, { label })}
                />
                <Select
                  label={t('dataTables.columnType')}
                  selectedKey={column.type}
                  isDisabled={readOnly}
                  description={used}
                  onSelectionChange={(key) =>
                    setColumn(index, { type: key as DataTableColumnType })
                  }
                  options={COLUMN_TYPES.map((type) => ({ id: type, label: typeLabel(type) }))}
                />
                {readOnly ? null : (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('dataTables.removeColumn', { name: column.key || index + 1 })}
                    onPress={() => removeColumnAt(index)}
                  >
                    ×
                  </Button>
                )}
              </li>
            );
          })}
        </ol>
        {readOnly ? null : (
          <div className="flows-inline-actions" data-add-column>
            <Button
              size="sm"
              isDisabled={atColumnLimit}
              onPress={() => {
                setAttempted(false);
                setDraft((before) => addColumn(before));
              }}
            >
              {t('dataTables.addColumn')}
            </Button>
            <span className="flows-muted">
              {t('dataTables.columnCount', {
                count: draft.columns.length,
                max: FLOW_LIMITS.dataTableColumns,
              })}
            </span>
          </div>
        )}
      </Part>

      <Part title={t('dataTables.rows')} help={readOnly ? undefined : t('dataTables.rowsHelp')}>
        <div className="flows-filters">
          <SearchField
            aria-label={t('dataTables.searchRows')}
            placeholder={t('dataTables.searchRows')}
            value={query}
            onChange={(text) => {
              setQuery(text);
              setPage(0);
            }}
          />
          <span className="flows-count" role="status">
            {t('dataTables.rowCount', { count: draft.rows.length, max: FLOW_LIMITS.dataTableRows })}
          </span>
          {readOnly ? null : (
            <span data-add-row>
              <Button size="sm" isDisabled={atRowLimit} onPress={addRow}>
                {t('dataTables.addRow')}
              </Button>
            </span>
          )}
        </div>
        {draft.rows.length === 0 ? (
          <p className="flows-muted">
            {t(readOnly ? 'dataTables.noRowsReadOnly' : 'dataTables.noRows')}
          </p>
        ) : shown.length === 0 ? (
          <p className="flows-muted">{t('dataTables.noRowMatch')}</p>
        ) : (
          <div className="flow-data-grid-wrap">
            <table className="flow-data-grid">
              <caption className="flows-visually-hidden">{t('dataTables.rows')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('dataTables.rowNumber')}</th>
                  <th scope="col">{t('dataTables.keyColumn')}</th>
                  {draft.columns.map((column, at) => (
                    <th scope="col" key={column.uid}>
                      {columnLabel(at)}
                      <span className="flows-muted"> · {typeLabel(column.type)}</span>
                    </th>
                  ))}
                  {readOnly ? null : (
                    <th scope="col">
                      <span className="flows-visually-hidden">{t('dataTables.rowActions')}</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {slice.map(({ row, index }, position) => (
                  <tr
                    key={row.uid}
                    {...(position === slice.length - 1 ? { 'data-last-row': '' } : {})}
                  >
                    <th scope="row" className="flows-numeric">
                      {index + 1}
                    </th>
                    {[-1, ...draft.columns.map((_, at) => at)].map((at) => {
                      const type = at < 0 ? 'string' : draft.columns[at]!.type;
                      const text = row.cells[at + 1] ?? '';
                      const name = t('dataTables.cellLabel', {
                        column: at < 0 ? t('dataTables.keyColumn') : columnLabel(at),
                        row: index + 1,
                      });
                      const bad = invalid.get(`${index}:${at}`);
                      const numeric = type === 'number' ? 'flows-numeric' : undefined;
                      if (readOnly)
                        return (
                          <td key={at} className={numeric}>
                            {type === 'boolean' && text ? typeLabelOf(t, text) : text}
                          </td>
                        );
                      return (
                        <td key={at} className={numeric}>
                          {type === 'boolean' ? (
                            <Select
                              aria-label={name}
                              selectedKey={booleanKey(text)}
                              isInvalid={!!bad}
                              errorMessage={bad}
                              onSelectionChange={(key) =>
                                setCell(index, at + 1, key === 'none' ? '' : String(key))
                              }
                              options={[
                                { id: 'none', label: t('dataTables.empty_value') },
                                { id: 'true', label: t('dataTables.true') },
                                { id: 'false', label: t('dataTables.false') },
                                ...(booleanKey(text) === 'other'
                                  ? [{ id: 'other', label: text }]
                                  : []),
                              ]}
                            />
                          ) : (
                            <TextField
                              aria-label={name}
                              value={text}
                              inputMode={type === 'number' ? 'decimal' : undefined}
                              isRequired={at < 0}
                              isInvalid={!!bad}
                              errorMessage={bad}
                              onChange={(value) => setCell(index, at + 1, value)}
                            />
                          )}
                        </td>
                      );
                    })}
                    {readOnly ? null : (
                      <td data-row-remove>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t('dataTables.removeRow', { row: index + 1 })}
                          onPress={() => removeRowAt(index, position)}
                        >
                          ×
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 ? (
          <nav className="flows-inline-actions" aria-label={t('dataTables.pages')}>
            <Button size="sm" isDisabled={current === 0} onPress={() => setPage(current - 1)}>
              {t('dataTables.previous')}
            </Button>
            <span className="flows-muted" aria-live="polite">
              {t('dataTables.page', { page: current + 1, pages })}
            </span>
            <Button
              size="sm"
              isDisabled={current >= pages - 1}
              onPress={() => setPage(current + 1)}
            >
              {t('dataTables.next')}
            </Button>
          </nav>
        ) : null}
      </Part>

      {readOnly ? null : (
        <footer className="flow-table-footer">
          <div aria-live="polite" className="flow-table-problems">
            {failure ? (
              <span className="flows-error-text">{failure.text}</span>
            ) : attempted && problems.length ? (
              <span className="flows-error-text">
                {t('dataTables.problemCount', { count: problems.length })}{' '}
                {problemText(t, problems[0]!, draft)}
              </span>
            ) : null}
          </div>
          {table ? (
            <Button variant="ghost" onPress={() => setDialog('delete')}>
              {t('dataTables.delete')}
            </Button>
          ) : null}
          <Button isDisabled={!dirty || saving} onPress={() => (table ? adopt(table) : onClose())}>
            {t('dataTables.discard')}
          </Button>
          <Button
            variant="primary"
            isPending={saving}
            isDisabled={!dirty && !!table}
            onPress={save}
          >
            {t(saving ? 'dataTables.saving' : 'dataTables.save')}
          </Button>
        </footer>
      )}

      {pendingLeave ? (
        <Dialog
          isOpen
          onOpenChange={(isOpen) => (!isOpen ? setPendingLeave(null) : undefined)}
          title={t('dataTables.leave.title')}
          footer={() => (
            <>
              <Button onPress={() => setPendingLeave(null)}>{t('dataTables.leave.stay')}</Button>
              <Button
                variant="danger"
                onPress={() => {
                  // the changes are let go: what was asked for goes ahead without asking again
                  leaveGuard.current = null;
                  setPendingLeave(null);
                  pendingLeave.run();
                }}
              >
                {t('dataTables.leave.discard')}
              </Button>
            </>
          )}
        >
          <p>{t('dataTables.leave.body')}</p>
        </Dialog>
      ) : null}
      {dialog === 'conflict' ? (
        <Dialog
          isOpen
          onOpenChange={(isOpen) => (!isOpen ? setDialog(null) : undefined)}
          title={t('dataTables.conflict.title')}
          footer={() => (
            <>
              <Button onPress={() => setDialog(null)}>{t('dataTables.leave.stay')}</Button>
              <Button
                variant="primary"
                onPress={() => {
                  setDialog(null);
                  load();
                }}
              >
                {t('dataTables.conflict.reload')}
              </Button>
            </>
          )}
        >
          <p>{t('dataTables.conflict.body')}</p>
        </Dialog>
      ) : null}
      {dialog === 'delete' && table ? (
        <DeleteTableDialog
          api={api}
          table={table}
          onClose={() => setDialog(null)}
          onDone={() => {
            toastQueue.add(
              { title: t('dataTables.deleted', { name: table.name }), tone: 'success' },
              { timeout: 4000 },
            );
            onClose();
          }}
        />
      ) : null}
    </section>
  );
}

const strip = ({ uid: _uid, ...column }: TableDraft['columns'][number]) => column;
const stripRow = (row: TableDraft['rows'][number]) => row.cells;

function booleanKey(text: string): 'none' | 'true' | 'false' | 'other' {
  const word = text.trim().toLowerCase();
  if (!word) return 'none';
  if (['true', 'yes', 'y', '1'].includes(word)) return 'true';
  if (['false', 'no', 'n', '0'].includes(word)) return 'false';
  return 'other';
}

function typeLabelOf(t: FlowT, text: string): string {
  const key = booleanKey(text);
  return key === 'true' ? t('dataTables.true') : key === 'false' ? t('dataTables.false') : text;
}

function Part({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <section className="flow-table-part">
      <h2>{title}</h2>
      {help ? <p className="flows-muted">{help}</p> : null}
      {children}
    </section>
  );
}

function DeleteTableDialog({
  api,
  table,
  onClose,
  onDone,
}: {
  api: DataTableApi;
  table: DataTableDetail;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation('flows');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = () => {
    setBusy(true);
    setError(null);
    api.remove(table.id).then(onDone, (failure) => {
      setBusy(false);
      setError(tableError(t, failure));
    });
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => (!isOpen && !busy ? onClose() : undefined)}
      title={t('dataTables.deleteTitle', { name: table.name })}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button
            variant="danger"
            onPress={remove}
            isPending={busy}
            isDisabled={table.usedBy.length > 0}
          >
            {t('dataTables.delete')}
          </Button>
        </>
      )}
    >
      <p>
        {table.usedBy.length
          ? t('dataTables.deleteInUse', { names: table.usedBy.map((flow) => flow.name).join(', ') })
          : t('dataTables.deleteBody', { count: table.rowCount })}
      </p>
      {error ? (
        <p className="flows-error-text" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
