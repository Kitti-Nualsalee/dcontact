/**
 * #1201 round 2: the Flows app in Console (ADR-042) — list, editor, entry points and voice prompt files.
 * Business hours have their own page (`?view=business-hours`, #1214); the editor links there.
 *
 * - the section and the open flow live in the URL (`section`, `flow`); ids only, no customer data
 * - the editor takes the full width: the shell leaves its submenu out and the editor links back
 * - what the user may do comes from the server (`canEdit`); the API checks the role on every request
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  SearchField,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
  useShellPageNav,
} from '@d-contact/ui-react';
import { ConsoleShell, type ConsoleShellProps } from '../shell/console-shell.js';
import type { FlowFamily } from '@d-contact/flow-engine';
import type { FlowApi, FlowKind, FlowSummary } from './api.js';
import { EntriesPage } from './entries.js';
import { FlowEditor, type LeaveGuard } from './editor.js';
import { ENTRY_CHIP, errorText, formatTime } from './labels.js';
import { PromptsPage } from './prompts-page.js';
import { AutomationPage } from './automation-page.js';
import { DataTablesPage } from './data-tables-page.js';
import { ImportFlowDialog } from './transfer-dialogs.js';
import './flows.css';

type ShellProps = Omit<
  ConsoleShellProps,
  'appId' | 'pageId' | 'onPageSelect' | 'children' | 'hideSubNav'
>;
const SECTIONS = ['flows', 'entries', 'prompts', 'data-tables', 'automation'] as const;
export type FlowsSection = (typeof SECTIONS)[number];

interface FlowsLocation {
  section: FlowsSection;
  flowId: string | null;
  /** #1372 6f the data table open in its editor; `new` for one not saved yet */
  tableId?: string | null;
}

function readLocation(): FlowsLocation {
  const params = new URL(window.location.href).searchParams;
  const section = SECTIONS.find((known) => known === params.get('section')) ?? 'flows';
  return {
    section,
    flowId: section === 'flows' ? params.get('flow') : null,
    tableId: section === 'data-tables' ? params.get('table') : null,
  };
}

/** the business hours page (#1214), keeping the tenant and other query values */
export function businessHoursHref(): string {
  const url = new URL(window.location.href);
  url.searchParams.set('view', 'business-hours');
  url.searchParams.delete('section');
  url.searchParams.delete('flow');
  return `${url.pathname}${url.search}`;
}

/** an old link to the former Flows › business hours section */
function isOldHoursLink(): boolean {
  return new URL(window.location.href).searchParams.get('section') === 'business-hours';
}

export function flowsHref(location: FlowsLocation): string {
  const url = new URL(window.location.href);
  url.searchParams.set('view', 'flows');
  if (location.section === 'flows') url.searchParams.delete('section');
  else url.searchParams.set('section', location.section);
  if (location.flowId) url.searchParams.set('flow', location.flowId);
  else url.searchParams.delete('flow');
  if (location.tableId) url.searchParams.set('table', location.tableId);
  else url.searchParams.delete('table');
  return `${url.pathname}${url.search}`;
}

export function FlowsPage({ shell, api }: { shell: ShellProps; api: FlowApi }) {
  const [location, setLocation] = useState(readLocation);
  useEffect(() => {
    if (isOldHoursLink()) window.location.replace(businessHoursHref());
  }, []);
  const shown = useRef(location);
  shown.current = location;
  const leaveGuard: LeaveGuard = useRef(null);
  const go = useCallback((next: FlowsLocation) => {
    window.history.pushState(null, '', flowsHref(next));
    setLocation(next);
    requestAnimationFrame(() => document.getElementById('flows-page-title')?.focus());
  }, []);
  useEffect(() => {
    const onPop = () => {
      const target = readLocation();
      const guard = leaveGuard.current;
      if (!guard) return setLocation(target);
      // unsaved changes: the step already happened, so the editor takes its address back and asks first
      window.history.pushState(null, '', flowsHref(shown.current));
      guard(() => go(target));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [go]);

  return (
    <ConsoleShell
      {...shell}
      appId="flows"
      pageId={location.section}
      hideSubNav={location.flowId !== null}
      onPageSelect={(pageId) => {
        const section = SECTIONS.find((known) => known === pageId);
        if (!section) return;
        const open = () => go({ section, flowId: null });
        if (leaveGuard.current) leaveGuard.current(open);
        else open();
      }}
    >
      {location.flowId ? (
        <FlowEditor
          key={location.flowId}
          api={api}
          flowId={location.flowId}
          onBack={() => go({ section: 'flows', flowId: null })}
          onOpenEntries={() => go({ section: 'entries', flowId: null })}
          onOpenHours={() => window.location.assign(businessHoursHref())}
          onOpenPrompts={() => go({ section: 'prompts', flowId: null })}
          onOpenFlow={(flowId) => go({ section: 'flows', flowId })}
          leaveGuard={leaveGuard}
        />
      ) : (
        <FlowsSectionContent location={location} api={api} go={go} leaveGuard={leaveGuard} />
      )}
    </ConsoleShell>
  );
}

function FlowsSectionContent({
  location,
  api,
  go,
  leaveGuard,
}: {
  location: FlowsLocation;
  api: FlowApi;
  go: (next: FlowsLocation) => void;
  leaveGuard: LeaveGuard;
}) {
  // a page with unsaved changes asks before anything here takes the user away
  const guarded = (next: FlowsLocation) =>
    leaveGuard.current ? leaveGuard.current(() => go(next)) : go(next);
  const inShell = useShellPageNav();
  const { t } = useTranslation('flows');
  return (
    <main className="flows-page">
      {inShell ? null : (
        <nav className="flows-tabs" aria-label={t('list.title')}>
          {SECTIONS.map((section) => (
            <a
              key={section}
              href={flowsHref({ section, flowId: null })}
              aria-current={location.section === section ? 'page' : undefined}
              onClick={(event) => {
                event.preventDefault();
                guarded({ section, flowId: null });
              }}
            >
              {t(
                section === 'flows'
                  ? 'list.title'
                  : section === 'data-tables'
                    ? 'dataTables.title'
                    : `${section}.title`,
              )}
            </a>
          ))}
        </nav>
      )}
      {location.section === 'entries' ? (
        <EntriesPage api={api} onOpenFlow={(flowId) => go({ section: 'flows', flowId })} />
      ) : location.section === 'automation' ? (
        <AutomationPage api={api.automation} />
      ) : location.section === 'data-tables' ? (
        <DataTablesPage
          api={api.dataTables}
          tableId={location.tableId ?? null}
          leaveGuard={leaveGuard}
          onOpenTable={(tableId) => guarded({ section: 'data-tables', flowId: null, tableId })}
          flowHref={(flowId) => flowsHref({ section: 'flows', flowId })}
          tableHref={(tableId) => flowsHref({ section: 'data-tables', flowId: null, tableId })}
          onOpenFlow={(flowId) => guarded({ section: 'flows', flowId })}
        />
      ) : location.section === 'prompts' ? (
        <PromptsPage
          api={api.prompts}
          flowHref={(flowId) => flowsHref({ section: 'flows', flowId })}
          onOpenFlow={(flowId) => go({ section: 'flows', flowId })}
        />
      ) : (
        <FlowList api={api} onOpen={(flowId) => go({ section: 'flows', flowId })} />
      )}
    </main>
  );
}

type ListState =
  | { status: 'loading' }
  | { status: 'error'; forbidden: boolean }
  | { status: 'ready'; canEdit: boolean; flows: FlowSummary[] };

type StatusFilter = 'all' | 'live' | 'draft' | 'never';

function FlowList({ api, onOpen }: { api: FlowApi; onOpen: (flowId: string) => void }) {
  const { t, i18n } = useTranslation('flows');
  const [state, setState] = useState<ListState>({ status: 'loading' });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);

  const load = useCallback(() => {
    setState({ status: 'loading' });
    api.list().then(
      (result) => setState({ status: 'ready', ...result }),
      (error: { status?: number }) =>
        setState({ status: 'error', forbidden: error.status === 403 }),
    );
  }, [api]);
  useEffect(load, [load]);

  const visible = useMemo(() => {
    if (state.status !== 'ready') return [];
    const needle = query.trim().toLocaleLowerCase();
    return state.flows.filter(
      (flow) =>
        (!needle ||
          flow.name.toLocaleLowerCase().includes(needle) ||
          flow.description.toLocaleLowerCase().includes(needle)) &&
        (filter === 'all' ||
          (filter === 'live' && flow.publishedVersion !== null) ||
          (filter === 'draft' && flow.draftVersion !== null) ||
          (filter === 'never' && flow.publishedVersion === null)),
    );
  }, [state, query, filter]);

  if (state.status === 'error' && state.forbidden)
    return (
      <section className="flows-notice" role="note">
        <h1 id="flows-page-title" tabIndex={-1}>
          {t('forbidden.title')}
        </h1>
        <p>{t('forbidden.body')}</p>
      </section>
    );

  return (
    <section className="flows-list" aria-busy={state.status === 'loading'}>
      <header className="flows-head">
        <div>
          <h1 id="flows-page-title" tabIndex={-1}>
            {t('list.title')}
          </h1>
          <p>{t('list.subtitle')}</p>
        </div>
        {state.status === 'ready' && state.canEdit ? (
          <div className="flows-head-actions">
            <Button onPress={() => setImporting(true)}>{t('transfer.import')}</Button>
            <Button variant="primary" onPress={() => setCreating(true)}>
              {t('list.create')}
            </Button>
          </div>
        ) : null}
      </header>
      {state.status === 'ready' && !state.canEdit ? (
        <p className="flows-banner" role="note">
          {t('list.readOnly')}
        </p>
      ) : null}
      {state.status === 'error' ? (
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('list.loadFailed')}</span>
          <Button size="sm" onPress={load}>
            {t('error.retry')}
          </Button>
        </div>
      ) : null}
      <div className="flows-filters">
        <SearchField
          aria-label={t('list.search')}
          placeholder={t('list.search')}
          value={query}
          onChange={setQuery}
        />
        <Select
          aria-label={t('list.statusFilter')}
          selectedKey={filter}
          onSelectionChange={(key) => setFilter(key as StatusFilter)}
          options={(['all', 'live', 'draft', 'never'] as const).map((id) => ({
            id,
            label: t(`list.filter.${id}`),
          }))}
        />
        {state.status === 'ready' ? (
          <span className="flows-count">{t('list.count', { count: visible.length })}</span>
        ) : null}
      </div>
      {state.status === 'loading' ? (
        <div className="flows-skeleton" aria-label={t('list.loading')}>
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      ) : state.status === 'ready' && state.flows.length === 0 ? (
        <div className="flows-empty">
          <h2>{t('list.empty.title')}</h2>
          <p>{t('list.empty.body')}</p>
          {state.canEdit ? (
            <Button variant="primary" onPress={() => setCreating(true)}>
              {t('list.create')}
            </Button>
          ) : null}
        </div>
      ) : state.status === 'ready' ? (
        <Table aria-label={t('list.title')} className="flows-table">
          <TableHeader>
            <Column isRowHeader>{t('list.col.name')}</Column>
            <Column>{t('list.col.family')}</Column>
            <Column>{t('list.col.status')}</Column>
            <Column>{t('list.col.versions')}</Column>
            <Column>{t('list.col.entries')}</Column>
            <Column>{t('list.col.updated')}</Column>
          </TableHeader>
          <TableBody
            renderEmptyState={() => (
              <div className="flows-empty">
                <p>{t('list.empty.filtered')}</p>
                <Button
                  size="sm"
                  onPress={() => {
                    setQuery('');
                    setFilter('all');
                  }}
                >
                  {t('list.empty.clear')}
                </Button>
              </div>
            )}
          >
            {visible.map((flow) => (
              <Row key={flow.id} id={flow.id}>
                <Cell>
                  <a
                    className="flows-name"
                    href={flowsHref({ section: 'flows', flowId: flow.id })}
                    onClick={(event) => {
                      event.preventDefault();
                      onOpen(flow.id);
                    }}
                  >
                    {flow.name}
                  </a>
                  {flow.description ? (
                    <span className="flows-description">{flow.description}</span>
                  ) : null}
                </Cell>
                <Cell>
                  <span className="flows-status">
                    <Badge>{t(`family.${flow.family}`)}</Badge>
                    {flow.kind === 'SUBFLOW' ? <Badge>{t('kind.SUBFLOW')}</Badge> : null}
                  </span>
                </Cell>
                <Cell>
                  <span className="flows-status">
                    {flow.publishedVersion !== null ? (
                      <Badge tone="success">
                        {t('status.published', { version: flow.publishedVersion })}
                      </Badge>
                    ) : null}
                    {flow.draftVersion !== null ? (
                      <Badge tone="info">{t('status.draft', { version: flow.draftVersion })}</Badge>
                    ) : null}
                    {flow.publishedVersion === null && flow.draftVersion === null ? (
                      <Badge>{t('status.neverPublished')}</Badge>
                    ) : null}
                  </span>
                </Cell>
                <Cell>
                  <span className="flows-numeric">
                    {[
                      flow.publishedVersion !== null
                        ? t('versions.live', { version: flow.publishedVersion })
                        : null,
                      flow.draftVersion !== null
                        ? t('versions.draft', { version: flow.draftVersion })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ') || '—'}
                  </span>
                </Cell>
                <Cell>
                  {flow.kind === 'SUBFLOW' ? (
                    // #1372 6e a subflow has no entry point: it is used by the flows that call it
                    <span className="flows-muted">
                      {flow.callers?.length
                        ? t('list.usedByNames', {
                            count: flow.callers.length,
                            flows: flow.callers.map((caller) => caller.name).join(', '),
                          })
                        : t('list.unused')}
                    </span>
                  ) : (
                    <EntryChips entries={flow.entries} />
                  )}
                </Cell>
                <Cell>
                  <time dateTime={flow.updatedAt}>{formatTime(flow.updatedAt, i18n.language)}</time>
                </Cell>
              </Row>
            ))}
          </TableBody>
        </Table>
      ) : null}
      {importing ? (
        <ImportFlowDialog
          api={api}
          onClose={() => setImporting(false)}
          onCreated={(flow) => {
            setImporting(false);
            onOpen(flow.id);
          }}
        />
      ) : null}
      {creating ? (
        <CreateFlowDialog
          api={api}
          onClose={() => setCreating(false)}
          onCreated={(flow) => {
            setCreating(false);
            onOpen(flow.id);
          }}
        />
      ) : null}
    </section>
  );
}

export function EntryChips({ entries }: { entries: FlowSummary['entries'] }) {
  const { t } = useTranslation('flows');
  if (entries.length === 0) return <span className="flows-muted">{t('list.noEntries')}</span>;
  const full = entries.map((entry) => `${t(`entryKind.${entry.kind}`)} ${entry.name}`).join(', ');
  return (
    <span className="flows-chips" title={full}>
      <span className="flows-visually-hidden">{full}</span>
      {entries.slice(0, 2).map((entry) => (
        <span
          key={`${entry.kind}:${entry.id}`}
          className={`flows-chip ${ENTRY_CHIP[entry.kind]}`}
          aria-hidden="true"
        >
          {t(`entryKind.${entry.kind}`)} · {entry.name}
        </span>
      ))}
      {entries.length > 2 ? (
        <span className="flows-chip" aria-hidden="true">
          {t('list.moreEntries', { count: entries.length - 2 })}
        </span>
      ) : null}
    </span>
  );
}

function CreateFlowDialog({
  api,
  onClose,
  onCreated,
}: {
  api: FlowApi;
  onClose: () => void;
  onCreated: (flow: FlowSummary) => void;
}) {
  const { t } = useTranslation('flows');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [family, setFamily] = useState<FlowFamily>('CHAT');
  const [kind, setKind] = useState<FlowKind>('FLOW');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);
  const submit = () => {
    if (!name.trim()) {
      setError({ field: 'name', text: t('error.VALIDATION_FAILED') });
      return;
    }
    setBusy(true);
    api.create({ name: name.trim(), description: description.trim(), family, kind }).then(
      (flow) => {
        toastQueue.add(
          { title: t('create.done', { name: flow.name }), tone: 'success' },
          { timeout: 4000 },
        );
        onCreated(flow);
      },
      (failure: { code?: string; field?: string }) => {
        setBusy(false);
        setError({
          field: failure.code === 'NAME_TAKEN' ? 'name' : failure.field,
          text: errorText(t, failure),
        });
      },
    );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('create.title')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="primary" onPress={submit} isDisabled={busy}>
            {t('create.submit')}
          </Button>
        </>
      )}
    >
      <form
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          label={t('create.name')}
          value={name}
          onChange={(value) => {
            setName(value);
            setError((current) => (current?.field === 'name' ? null : current));
          }}
          maxLength={80}
          isRequired
          autoFocus
          validationBehavior="aria"
          isInvalid={error?.field === 'name'}
          errorMessage={error?.field === 'name' ? error.text : undefined}
        />
        <TextField
          label={t('create.description')}
          value={description}
          onChange={setDescription}
          maxLength={500}
          multiline
        />
        <Select
          label={t('create.family')}
          selectedKey={family}
          onSelectionChange={(key) => setFamily(key === 'VOICE' ? 'VOICE' : 'CHAT')}
          description={t(`create.familyHelp.${family}`)}
          options={[
            { id: 'CHAT', label: t('family.CHAT') },
            { id: 'VOICE', label: t('family.VOICE') },
          ]}
        />
        <Select
          label={t('create.kind')}
          selectedKey={kind}
          onSelectionChange={(key) => setKind(key === 'SUBFLOW' ? 'SUBFLOW' : 'FLOW')}
          description={t(`create.kindHelp.${kind}`)}
          options={[
            { id: 'FLOW', label: t('kind.FLOW') },
            { id: 'SUBFLOW', label: t('kind.SUBFLOW') },
          ]}
        />
        {error && error.field !== 'name' ? (
          <p className="flows-error" role="alert">
            {error.text}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
