/**
 * #1194: trunks of each provider, the numbers bound to them and the tenants on the voice edge (ADR-038 §3)
 *
 * - one page: tenants on the edge, trunks, numbers and the latest changes; Kamailio reads every call, so a saved
 *   change applies to the next call
 * - an inline editor opens above the tables (no modal); after saving or cancelling, focus goes back to the button
 *   that opened it
 * - a row is removed only after it is turned off (the server enforces the same rule), and a dialog names it first
 * - an auditor sees everything read-only
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Button,
  Cell,
  Checkbox,
  Column,
  Dialog,
  toastQueue,
  Row,
  SearchField,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
} from '@d-contact/ui-react';
import type { MessageKey } from './i18n/messages.js';
import type { PlatformApi } from './api.js';
import type { ErrorEnvelope } from './model.js';
import { asEnvelope, Chip, ErrorAlert, PageHeading } from './shared-ui.js';
import { usePlatformText } from './use-platform-text.js';
import {
  CHANGE_ACTION_LABELS,
  CHANGE_ENTITY_LABELS,
  CHANGE_FIELD_LABELS,
  EMPTY_NUMBER,
  EMPTY_TRUNK,
  ROUTE_KIND_LABELS,
  VOICE_EDGE_ROUTE_KINDS,
  canRemoveTrunk,
  edgeTenantBody,
  edgeTenantDraft,
  numberBody,
  numberDraft,
  trunkBody,
  trunkDraft,
  trunksForTenant,
  validateEdgeTenantDraft,
  validateNumberDraft,
  validateTrunkDraft,
  voiceEdgeServerErrors,
  type EdgeTenantDraft,
  type NumberDraft,
  type TrunkDraft,
  type VoiceEdgeNumber,
  type VoiceEdgeOverview,
  type VoiceEdgeTenant,
  type VoiceEdgeTenantRef,
  type VoiceEdgeTrunk,
  actorLabel,
} from './voice-edge-model.js';

type Editor =
  | { kind: 'tenant'; tenant?: VoiceEdgeTenant; opener: string }
  | { kind: 'trunk'; trunk?: VoiceEdgeTrunk; opener: string }
  | { kind: 'number'; number?: VoiceEdgeNumber; opener: string };

type Saved = (next: VoiceEdgeOverview, message: string) => void;
/** someone else saved first: the page reloads and the operator opens the row again */
const StaleContext = createContext<() => void>(() => {});
/** a save that finishes after its editor was replaced still refreshes the tables, without closing the new editor */
const RefreshContext = createContext<(next: VoiceEdgeOverview) => void>(() => {});
/** an editor reports whether its draft differs from what it opened with */
const DirtyContext = createContext<(dirty: boolean) => void>(() => {});

function useReportDirty(draft: unknown) {
  const report = useContext(DirtyContext);
  const [initial] = useState(() => JSON.stringify(draft));
  const dirty = JSON.stringify(draft) !== initial;
  useEffect(() => report(dirty), [dirty, report]);
}
type Errors = Partial<Record<string, MessageKey>>;

const tenantLabel = (tenant: VoiceEdgeTenantRef | null, fallback: string) =>
  tenant ? `${tenant.tenantName} (${tenant.tenantSlug})` : fallback;

export function VoiceEdgePage({
  api,
  canMutate,
  selfSubject,
}: {
  api: PlatformApi;
  canMutate: boolean;
  /** the signed-in operator, so the change list can say "you" */
  selfSubject: string;
}) {
  const { t } = usePlatformText();
  const [overview, setOverview] = useState<VoiceEdgeOverview | null>(null);
  const [loadError, setLoadError] = useState<ErrorEnvelope | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // opening another editor over a changed draft asks first
  const [pending, setPending] = useState<{ next: Editor; item: string } | null>(null);
  const dirty = useRef(false);
  const reportDirty = useCallback((next: boolean) => {
    dirty.current = next;
  }, []);
  const returnFocus = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setOverview(await api.voiceEdge());
    } catch (caught) {
      setLoadError(asEnvelope(caught));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // the opener may be a row button of a row that was just removed: fall back to the add button of that section
  useEffect(() => {
    if (editor || !returnFocus.current) return;
    const target =
      document.getElementById(returnFocus.current) ??
      document.getElementById(`voice-edge-add-${returnFocus.current.split('-')[2] ?? ''}`);
    target?.focus();
    returnFocus.current = null;
  }, [editor, overview]);

  const show = (next: Editor | null) => {
    dirty.current = false;
    if (next) setNotice(null);
    setEditor(next);
  };
  const open = (next: Editor) => {
    if (editor && dirty.current && editor.opener !== next.opener) {
      // the editor may be scrolled out of view: name what would be dropped, as its heading says
      const item = document.getElementById('voice-edge-editor-title')?.textContent ?? '';
      setPending({ next, item });
    } else if (editor?.opener !== next.opener) show(next);
  };
  const close = () => {
    returnFocus.current = editor?.opener ?? null;
    show(null);
  };
  const saved: Saved = (next, message) => {
    setOverview(next);
    toastQueue.add({ title: message, tone: 'success' }, { timeout: 5000 });
    close();
  };
  const stale = useCallback(() => {
    returnFocus.current = editor?.opener ?? null;
    dirty.current = false;
    setEditor(null);
    setNotice(t('voiceEdge.conflict'));
    void load();
  }, [editor, load, t]);

  const actions = canMutate ? (
    <>
      <Button
        id="voice-edge-add-number"
        variant="primary"
        onPress={() => open({ kind: 'number', opener: 'voice-edge-add-number' })}
      >
        {t('voiceEdge.numbers.add')}
      </Button>
    </>
  ) : undefined;

  if (loadError)
    return (
      <PageHeading title={t('voiceEdge.title')}>
        {loadError.status === 404 ? (
          <p role="status" className="callout warning">
            {t('voiceEdge.notConfigured')}
          </p>
        ) : (
          <ErrorAlert error={loadError} onRetry={() => void load()} />
        )}
      </PageHeading>
    );
  if (!overview)
    return (
      <PageHeading title={t('voiceEdge.title')} subtitle={t('voiceEdge.loading')}>
        <div className="card pad" aria-busy="true">
          <p className="sr-only" role="status">
            {t('voiceEdge.loading')}
          </p>
          <div className="skeleton-line short" aria-hidden="true" />
          <div className="skeleton-line" aria-hidden="true" />
        </div>
      </PageHeading>
    );

  return (
    <PageHeading title={t('voiceEdge.title')} subtitle={t('voiceEdge.subtitle')} actions={actions}>
      {!canMutate ? (
        <p role="status" className="callout warning">
          {t('voiceEdge.readOnly')}
        </p>
      ) : null}
      <p className="sr-only" role="status" aria-live="polite">
        {notice ?? ''}
      </p>
      {notice ? <p className="callout info">{notice}</p> : null}

      <Dialog
        isOpen={!!pending}
        onOpenChange={(isOpen) => {
          if (isOpen) return;
          setPending(null);
          // keep editing: back to the editor that holds the draft, not the row button just pressed
          requestAnimationFrame(() => document.getElementById('voice-edge-editor-title')?.focus());
        }}
        title={t('voiceEdge.discardTitle')}
        role="alertdialog"
        describedBy="voice-edge-discard-body"
        footer={(closeDialog) => (
          <>
            <Button autoFocus onPress={closeDialog}>
              {t('voiceEdge.keepEditing')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                const next = pending?.next;
                closeDialog();
                setPending(null);
                if (next) show(next);
              }}
            >
              {t('voiceEdge.discard')}
            </Button>
          </>
        )}
      >
        <p id="voice-edge-discard-body">
          {t('voiceEdge.discardBody', { item: pending?.item ?? '' })}
        </p>
      </Dialog>

      <StaleContext.Provider value={stale}>
        <RefreshContext.Provider value={setOverview}>
          <DirtyContext.Provider value={reportDirty}>
            {editor?.kind === 'tenant' ? (
              <TenantEditor
                key={editor.opener}
                api={api}
                overview={overview}
                tenant={editor.tenant}
                onSaved={saved}
                onCancel={close}
              />
            ) : editor?.kind === 'trunk' ? (
              <TrunkEditor
                key={editor.opener}
                api={api}
                overview={overview}
                trunk={editor.trunk}
                onSaved={saved}
                onCancel={close}
              />
            ) : editor?.kind === 'number' ? (
              <NumberEditor
                key={editor.opener}
                api={api}
                overview={overview}
                number={editor.number}
                onSaved={saved}
                onCancel={close}
              />
            ) : null}
          </DirtyContext.Provider>
        </RefreshContext.Provider>
      </StaleContext.Provider>

      <TenantTable overview={overview} canMutate={canMutate} onEdit={open} />
      <TrunkTable overview={overview} canMutate={canMutate} onEdit={open} />
      <NumberTable overview={overview} canMutate={canMutate} onEdit={open} />
      <ChangeTable overview={overview} selfSubject={selfSubject} />
    </PageHeading>
  );
}

// ── tables ──

function OnOff({ enabled }: { enabled: boolean }) {
  const { t } = usePlatformText();
  return (
    <Chip tone={enabled ? 'success' : 'neutral'}>
      {enabled ? t('voiceEdge.on') : t('voiceEdge.off')}
    </Chip>
  );
}

function TrunkTable({
  overview,
  canMutate,
  onEdit,
}: {
  overview: VoiceEdgeOverview;
  canMutate: boolean;
  onEdit: (editor: Editor) => void;
}) {
  const { t } = usePlatformText();
  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>{t('voiceEdge.trunks.title')}</h2>
          <p className="muted small">{t('voiceEdge.trunks.hint')}</p>
        </div>
        {canMutate ? (
          <Button
            id="voice-edge-add-trunk"
            onPress={() => onEdit({ kind: 'trunk', opener: 'voice-edge-add-trunk' })}
          >
            {t('voiceEdge.trunks.add')}
          </Button>
        ) : null}
      </div>
      {overview.trunks.length === 0 ? (
        <p className="muted pad">{t('voiceEdge.trunks.empty')}</p>
      ) : (
        <Table aria-label={t('voiceEdge.trunks.title')}>
          <TableHeader>
            <Column id="trunk" isRowHeader>
              {t('voiceEdge.trunks.trunk')}
            </Column>
            <Column id="provider">{t('voiceEdge.trunks.provider')}</Column>
            <Column id="owner">{t('voiceEdge.trunks.owner')}</Column>
            <Column id="source">{t('voiceEdge.trunks.sourceIp')}</Column>
            <Column id="target">{t('voiceEdge.trunks.target')}</Column>
            <Column id="numbers">{t('voiceEdge.trunks.numbers')}</Column>
            <Column id="status">{t('voiceEdge.status')}</Column>
            <Column id="action">{t('voiceEdge.actions')}</Column>
          </TableHeader>
          <TableBody>
            {overview.trunks.map((trunk) => (
              <Row key={trunk.id} id={trunk.id}>
                <Cell>
                  {trunk.name}
                  <br />
                  <span className="code small">{trunk.id}</span>
                </Cell>
                <Cell>{trunk.provider || '—'}</Cell>
                <Cell>
                  {tenantLabel(trunk.tenant, trunk.sipDomain ?? t('voiceEdge.trunks.shared'))}
                </Cell>
                <Cell>
                  <span className="number">{trunk.sourceIp}</span>
                </Cell>
                <Cell>
                  <span className="number">
                    {trunk.host}:{trunk.port}
                  </span>{' '}
                  <span className="muted small">{trunk.transport.toUpperCase()}</span>
                </Cell>
                <Cell>{trunk.numberCount}</Cell>
                <Cell>
                  <OnOff enabled={trunk.enabled} />
                </Cell>
                <Cell>
                  {canMutate ? (
                    <Button
                      id={`voice-edge-trunk-${trunk.id}`}
                      variant="ghost"
                      aria-label={t('voiceEdge.editFor', { name: trunk.name })}
                      onPress={() =>
                        onEdit({ kind: 'trunk', trunk, opener: `voice-edge-trunk-${trunk.id}` })
                      }
                    >
                      {t('voiceEdge.edit')}
                    </Button>
                  ) : (
                    '—'
                  )}
                </Cell>
              </Row>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

const NUMBER_PAGE_SIZE = 50;

/** database column names in the change history are shown with their labels; an unknown column keeps its name */
function changeFieldLabel(field: string, t: (key: MessageKey) => string) {
  const key = (CHANGE_FIELD_LABELS as Record<string, MessageKey | undefined>)[field];
  return key ? t(key) : field;
}

function NumberTable({
  overview,
  canMutate,
  onEdit,
}: {
  overview: VoiceEdgeOverview;
  canMutate: boolean;
  onEdit: (editor: Editor) => void;
}) {
  const { t } = usePlatformText();
  const [query, setQuery] = useState('');
  const [trunkId, setTrunkId] = useState('all');
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase().replace(/[\s-]/g, '');
    return overview.numbers.filter(
      (number) =>
        (trunkId === 'all' || number.trunkId === trunkId) &&
        (!needle ||
          number.e164.includes(needle) ||
          number.routeTo.includes(needle) ||
          (number.tenant?.tenantName.toLowerCase().includes(needle) ?? false) ||
          (number.tenant?.tenantSlug.includes(needle) ?? false)),
    );
  }, [overview.numbers, query, trunkId]);
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / NUMBER_PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const shown = rows.slice(current * NUMBER_PAGE_SIZE, (current + 1) * NUMBER_PAGE_SIZE);
  return (
    <div className="card">
      <div className="pad">
        <h2>{t('voiceEdge.numbers.title')}</h2>
        <p className="muted small">{t('voiceEdge.numbers.hint')}</p>
        <div className="filters">
          <SearchField
            label={t('voiceEdge.numbers.search')}
            value={query}
            onChange={(value) => {
              setQuery(value);
              setPage(0);
            }}
            autoComplete="off"
          />
          <Select
            label={t('voiceEdge.numbers.trunkFilter')}
            selectedKey={trunkId}
            onSelectionChange={(key) => {
              setTrunkId(String(key ?? 'all'));
              setPage(0);
            }}
            options={[
              { id: 'all', label: t('voiceEdge.numbers.allTrunks') },
              ...overview.trunks.map((trunk) => ({
                id: trunk.id,
                label: `${trunk.name} (${trunk.provider || trunk.id})`,
              })),
            ]}
          />
        </div>
      </div>
      {overview.numbers.length === 0 ? (
        <p className="muted pad">{t('voiceEdge.numbers.empty')}</p>
      ) : rows.length === 0 ? (
        <p className="muted pad">{t('voiceEdge.numbers.noMatch')}</p>
      ) : (
        <Table aria-label={t('voiceEdge.numbers.title')}>
          <TableHeader>
            <Column id="number" isRowHeader>
              {t('voiceEdge.numbers.number')}
            </Column>
            <Column id="tenant">{t('voiceEdge.numbers.tenant')}</Column>
            <Column id="trunk">{t('voiceEdge.numbers.trunk')}</Column>
            <Column id="route">{t('voiceEdge.numbers.route')}</Column>
            <Column id="status">{t('voiceEdge.status')}</Column>
            <Column id="action">{t('voiceEdge.actions')}</Column>
          </TableHeader>
          <TableBody>
            {shown.map((number) => (
              <Row key={number.e164} id={number.e164}>
                <Cell>
                  <span className="number">{number.e164}</span>
                </Cell>
                <Cell>{tenantLabel(number.tenant, number.sipDomain)}</Cell>
                <Cell>
                  <span className="code">{number.trunkId}</span>
                </Cell>
                <Cell>
                  {number.routeKind
                    ? t(ROUTE_KIND_LABELS[number.routeKind])
                    : t('voiceEdge.route.unknown')}{' '}
                  <span className="number muted small">{number.routeTo}</span>
                </Cell>
                <Cell>
                  <OnOff enabled={number.enabled} />
                </Cell>
                <Cell>
                  {canMutate ? (
                    <Button
                      id={`voice-edge-number-${number.e164.replace('+', 'p')}`}
                      variant="ghost"
                      aria-label={t('voiceEdge.editFor', { name: number.e164 })}
                      onPress={() =>
                        onEdit({
                          kind: 'number',
                          number,
                          opener: `voice-edge-number-${number.e164.replace('+', 'p')}`,
                        })
                      }
                    >
                      {t('voiceEdge.edit')}
                    </Button>
                  ) : (
                    '—'
                  )}
                </Cell>
              </Row>
            ))}
          </TableBody>
        </Table>
      )}
      {rows.length > 0 ? (
        <div className="pad table-foot">
          <p className="muted small" role="status">
            {t('voiceEdge.numbers.showing', {
              from: current * NUMBER_PAGE_SIZE + 1,
              to: current * NUMBER_PAGE_SIZE + shown.length,
              total: rows.length,
            })}
          </p>
          {pages > 1 ? (
            <div className="actions">
              <Button
                variant="ghost"
                isDisabled={current === 0}
                onPress={() => setPage(current - 1)}
              >
                {t('voiceEdge.numbers.previous')}
              </Button>
              <Button
                variant="ghost"
                isDisabled={current >= pages - 1}
                onPress={() => setPage(current + 1)}
              >
                {t('voiceEdge.numbers.next')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function TenantTable({
  overview,
  canMutate,
  onEdit,
}: {
  overview: VoiceEdgeOverview;
  canMutate: boolean;
  onEdit: (editor: Editor) => void;
}) {
  const { t } = usePlatformText();
  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>{t('voiceEdge.tenants.title')}</h2>
          <p className="muted small">{t('voiceEdge.tenants.hint')}</p>
        </div>
        {canMutate ? (
          <Button
            id="voice-edge-add-tenant"
            onPress={() => onEdit({ kind: 'tenant', opener: 'voice-edge-add-tenant' })}
          >
            {t('voiceEdge.tenants.add')}
          </Button>
        ) : null}
      </div>
      {overview.tenants.length === 0 ? (
        <p className="muted pad">{t('voiceEdge.tenants.empty')}</p>
      ) : (
        <Table aria-label={t('voiceEdge.tenants.title')}>
          <TableHeader>
            <Column id="tenant" isRowHeader>
              {t('voiceEdge.tenants.tenant')}
            </Column>
            <Column id="domain">{t('voiceEdge.tenants.sipDomain')}</Column>
            <Column id="max">{t('voiceEdge.tenants.maxChannels')}</Column>
            <Column id="numbers">{t('voiceEdge.trunks.numbers')}</Column>
            <Column id="status">{t('voiceEdge.status')}</Column>
            <Column id="action">{t('voiceEdge.actions')}</Column>
          </TableHeader>
          <TableBody>
            {overview.tenants.map((tenant) => (
              <Row key={tenant.sipDomain} id={tenant.sipDomain}>
                <Cell>{tenantLabel(tenant.tenant, t('voiceEdge.tenants.unknown'))}</Cell>
                <Cell>
                  <span className="code">{tenant.sipDomain}</span>
                </Cell>
                <Cell>{tenant.maxChannels}</Cell>
                <Cell>{tenant.numberCount}</Cell>
                <Cell>
                  <OnOff enabled={tenant.enabled} />
                </Cell>
                <Cell>
                  {canMutate && tenant.tenant ? (
                    <Button
                      id={`voice-edge-tenant-${tenant.tenant.tenantId}`}
                      variant="ghost"
                      aria-label={t('voiceEdge.editFor', { name: tenant.tenant.tenantName })}
                      onPress={() =>
                        onEdit({
                          kind: 'tenant',
                          tenant,
                          opener: `voice-edge-tenant-${tenant.tenant!.tenantId}`,
                        })
                      }
                    >
                      {t('voiceEdge.edit')}
                    </Button>
                  ) : (
                    '—'
                  )}
                </Cell>
              </Row>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

function ChangeTable({
  overview,
  selfSubject,
}: {
  overview: VoiceEdgeOverview;
  selfSubject: string;
}) {
  const { t, formatTime } = usePlatformText();
  return (
    <div className="card">
      <h2 className="pad">{t('voiceEdge.changes.title')}</h2>
      {overview.recentChanges.length === 0 ? (
        <p className="muted pad">{t('voiceEdge.changes.empty')}</p>
      ) : (
        <Table aria-label={t('voiceEdge.changes.title')}>
          <TableHeader>
            <Column id="when" isRowHeader>
              {t('voiceEdge.changes.when')}
            </Column>
            <Column id="what">{t('voiceEdge.changes.what')}</Column>
            <Column id="fields">{t('voiceEdge.changes.fields')}</Column>
            <Column id="who">{t('voiceEdge.changes.who')}</Column>
            <Column id="reason">{t('voiceEdge.changes.reason')}</Column>
          </TableHeader>
          <TableBody>
            {overview.recentChanges.map((change) => (
              <Row key={change.id} id={change.id}>
                <Cell>
                  <span className="number">{formatTime(change.occurredAt)}</span>
                </Cell>
                <Cell>
                  {t(CHANGE_ACTION_LABELS[change.action])} {t(CHANGE_ENTITY_LABELS[change.entity])}{' '}
                  <span className="code">{change.entityKey}</span>
                </Cell>
                <Cell>
                  {change.changedFields.map((field) => changeFieldLabel(field, t)).join(', ')}
                </Cell>
                <Cell>
                  {(() => {
                    const actor = actorLabel(change.actor, selfSubject);
                    return (
                      <span className="truncate" title={change.actor}>
                        {actor.self ? t('voiceEdge.changes.you') : null}
                        {actor.short ? (
                          <>
                            <span className="code" aria-hidden={actor.short !== change.actor}>
                              {actor.short}
                            </span>
                            {actor.short !== change.actor ? (
                              <span className="sr-only">{change.actor}</span>
                            ) : null}
                          </>
                        ) : null}
                      </span>
                    );
                  })()}
                </Cell>
                <Cell>{change.reason}</Cell>
              </Row>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

// ── editors ──

/** shared save flow: client checks, server field errors, revision conflicts and focus on the first wrong field */
function useEditorSave<F extends string>(fieldIds: Record<F, string>) {
  const [errors, setErrors] = useState<Errors>({});
  const [saveError, setSaveError] = useState<ErrorEnvelope | null>(null);
  const [saving, setSaving] = useState(false);
  const onStale = useContext(StaleContext);
  const refresh = useContext(RefreshContext);
  const alive = useRef(true);
  // set on every mount: StrictMode mounts, cleans up and mounts again
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const pendingFocus = useRef<Errors | null>(null);
  // fields are disabled while saving, so focus moves only after they are enabled again
  useEffect(() => {
    if (saving || !pendingFocus.current) return;
    const found = pendingFocus.current;
    pendingFocus.current = null;
    focusFirst(found);
  });
  const focusFirst = (found: Errors) => {
    const first = (Object.keys(fieldIds) as F[]).find((field) => found[field]);
    if (first) document.getElementById(fieldIds[first])?.focus();
    return !!first;
  };
  const run = async (
    found: Errors,
    send: () => Promise<VoiceEdgeOverview>,
    onDone: (next: VoiceEdgeOverview) => void,
  ) => {
    setErrors(found);
    setSaveError(null);
    if (focusFirst(found)) return;
    setSaving(true);
    try {
      const next = await send();
      if (alive.current) onDone(next);
      else refresh(next);
    } catch (caught) {
      // the editor was replaced while saving: its errors and conflicts belong to nobody now
      if (!alive.current) return;
      const envelope = asEnvelope(caught);
      if (
        envelope.code === 'REVISION_CONFLICT' ||
        (envelope.code === 'NOT_FOUND' && envelope.status === 404)
      ) {
        setSaving(false);
        onStale();
        return;
      }
      const fieldErrors = voiceEdgeServerErrors(envelope.fieldErrors);
      setErrors(fieldErrors);
      setSaveError(envelope);
      pendingFocus.current = fieldErrors;
      setSaving(false);
      return;
    }
    setSaving(false);
  };
  const clear = (field: string) => setErrors((current) => ({ ...current, [field]: undefined }));
  return { errors, saveError, saving, run, clear };
}

function EditorCard({
  title,
  children,
  focusKey,
}: {
  title: string;
  children: ReactNode;
  focusKey: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [focusKey]);
  return (
    <section className="card pad editor" aria-labelledby="voice-edge-editor-title">
      <h2 id="voice-edge-editor-title" ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {children}
    </section>
  );
}

function ReadOnlyValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="readonly-value">
      <span className="small muted">{label}</span>
      <span className="code">{value}</span>
    </div>
  );
}

function ReasonField({
  id,
  value,
  onChange,
  error,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error?: MessageKey;
  disabled: boolean;
}) {
  const { t } = usePlatformText();
  return (
    <TextField
      id={id}
      label={t('voiceEdge.reason')}
      description={t('voiceEdge.reasonHint')}
      value={value}
      onChange={onChange}
      autoComplete="off"
      maxLength={500}
      isDisabled={disabled}
      validationBehavior="aria"
      isRequired
      isInvalid={!!error}
      errorMessage={error ? t(error) : undefined}
    />
  );
}

function EditorActions({
  saving,
  onCancel,
  removal,
}: {
  saving: boolean;
  onCancel: () => void;
  removal?: {
    allowed: boolean;
    hint: MessageKey;
    title: string;
    confirmLabel: string;
    onRemove: () => void;
  };
}) {
  const { t } = usePlatformText();
  const [asking, setAsking] = useState(false);
  return (
    <>
      {removal && !removal.allowed ? <p className="muted small">{t(removal.hint)}</p> : null}
      {removal ? (
        <Dialog
          isOpen={asking}
          onOpenChange={setAsking}
          title={removal.title}
          role="alertdialog"
          describedBy="voice-edge-remove-body"
          footer={(closeDialog) => (
            <>
              <Button autoFocus onPress={closeDialog}>
                {t('voiceEdge.cancel')}
              </Button>
              <Button
                variant="danger"
                onPress={() => {
                  closeDialog();
                  removal.onRemove();
                }}
              >
                {removal.confirmLabel}
              </Button>
            </>
          )}
        >
          <p id="voice-edge-remove-body">{t('voiceEdge.removeConfirm')}</p>
        </Dialog>
      ) : null}
      <div className="actions end">
        {removal?.allowed ? (
          <Button variant="danger" isDisabled={saving} onPress={() => setAsking(true)}>
            {t('voiceEdge.remove')}
          </Button>
        ) : null}
        <Button variant="ghost" isDisabled={saving} onPress={onCancel}>
          {t('voiceEdge.cancel')}
        </Button>
        <Button variant="primary" type="submit" isDisabled={saving}>
          {saving ? t('voiceEdge.saving') : t('voiceEdge.save')}
        </Button>
      </div>
    </>
  );
}

const TENANT_FIELDS = {
  tenantId: 'edge-tenant-tenant',
  maxChannels: 'edge-tenant-max',
  reason: 'edge-tenant-reason',
} as const;

function TenantEditor({
  api,
  overview,
  tenant,
  onSaved,
  onCancel,
}: {
  api: PlatformApi;
  overview: VoiceEdgeOverview;
  tenant?: VoiceEdgeTenant;
  onSaved: Saved;
  onCancel: () => void;
}) {
  const { t } = usePlatformText();
  const [draft, setDraft] = useState<EdgeTenantDraft>(() => edgeTenantDraft(tenant));
  useReportDirty(draft);
  const { errors, saveError, saving, run, clear } = useEditorSave(TENANT_FIELDS);
  const change = <K extends keyof EdgeTenantDraft>(field: K, value: EdgeTenantDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    clear(field);
  };
  const name = tenant?.tenant?.tenantName;
  return (
    <EditorCard
      title={name ? t('voiceEdge.tenants.editTitle', { name }) : t('voiceEdge.tenants.addTitle')}
      focusKey={tenant?.sipDomain ?? 'new-tenant'}
    >
      <form
        className="editor-grid"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void run(
            validateEdgeTenantDraft(draft),
            () =>
              api.setVoiceEdgeTenant(draft.tenantId, edgeTenantBody(draft, tenant?.revision ?? 0)),
            (next) =>
              onSaved(
                next,
                t('voiceEdge.tenants.saved', {
                  name:
                    name ??
                    overview.availableTenants.find((item) => item.tenantId === draft.tenantId)
                      ?.tenantName ??
                    draft.tenantId,
                }),
              ),
          );
        }}
      >
        {tenant ? (
          <ReadOnlyValue label={t('voiceEdge.tenants.sipDomain')} value={tenant.sipDomain} />
        ) : overview.availableTenants.length === 0 ? (
          <p className="callout info">{t('voiceEdge.tenants.noneAvailable')}</p>
        ) : (
          <Select
            id={TENANT_FIELDS.tenantId}
            label={t('voiceEdge.tenants.tenant')}
            description={t('voiceEdge.tenants.tenantHint')}
            selectedKey={draft.tenantId || null}
            onSelectionChange={(key) => change('tenantId', String(key ?? ''))}
            isDisabled={saving}
            validationBehavior="aria"
            isRequired
            isInvalid={!!errors.tenantId}
            errorMessage={errors.tenantId ? t(errors.tenantId) : undefined}
            options={overview.availableTenants.map((item) => ({
              id: item.tenantId,
              label: `${item.tenantName} (${item.sipDomain})`,
            }))}
          />
        )}
        <TextField
          id={TENANT_FIELDS.maxChannels}
          label={t('voiceEdge.tenants.maxChannels')}
          description={t('voiceEdge.tenants.maxChannelsHint')}
          value={draft.maxChannels}
          onChange={(value) => change('maxChannels', value)}
          inputMode="numeric"
          autoComplete="off"
          maxLength={5}
          isDisabled={saving}
          validationBehavior="aria"
          isRequired
          isInvalid={!!errors.maxChannels}
          errorMessage={errors.maxChannels ? t(errors.maxChannels) : undefined}
        />
        <div className="span-all">
          <Checkbox
            isSelected={draft.enabled}
            onChange={(value) => change('enabled', value)}
            isDisabled={saving}
          >
            {t('voiceEdge.tenants.enabled')}
          </Checkbox>
        </div>
        <div className="span-all">
          <ReasonField
            id={TENANT_FIELDS.reason}
            value={draft.reason}
            onChange={(value) => change('reason', value)}
            error={errors.reason}
            disabled={saving}
          />
        </div>
        <div className="span-all">
          {saveError ? <ErrorAlert error={saveError} /> : null}
          <EditorActions saving={saving} onCancel={onCancel} />
        </div>
      </form>
    </EditorCard>
  );
}

const TRUNK_FIELDS = {
  id: 'edge-trunk-id',
  name: 'edge-trunk-name',
  provider: 'edge-trunk-provider',
  tenantId: 'edge-trunk-tenant',
  sourceIp: 'edge-trunk-source',
  host: 'edge-trunk-host',
  port: 'edge-trunk-port',
  transport: 'edge-trunk-transport',
  enabled: 'edge-trunk-enabled',
  reason: 'edge-trunk-reason',
} as const;

function TrunkEditor({
  api,
  overview,
  trunk,
  onSaved,
  onCancel,
}: {
  api: PlatformApi;
  overview: VoiceEdgeOverview;
  trunk?: VoiceEdgeTrunk;
  onSaved: Saved;
  onCancel: () => void;
}) {
  const { t } = usePlatformText();
  const [draft, setDraft] = useState<TrunkDraft>(() => (trunk ? trunkDraft(trunk) : EMPTY_TRUNK));
  useReportDirty(draft);
  const { errors, saveError, saving, run, clear } = useEditorSave(TRUNK_FIELDS);
  const change = <K extends keyof TrunkDraft>(field: K, value: TrunkDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    clear(field);
  };
  const isNew = !trunk;
  const tenants = overview.tenants.flatMap((item) => (item.tenant ? [item.tenant] : []));
  const text = (
    field: 'id' | 'name' | 'provider' | 'sourceIp' | 'host' | 'port',
    extra: { description?: string; maxLength: number; inputMode?: 'numeric' | 'decimal' },
  ) => (
    <TextField
      id={TRUNK_FIELDS[field]}
      label={t(`voiceEdge.trunkForm.${field}`)}
      description={extra.description}
      value={draft[field]}
      onChange={(value) => change(field, value)}
      autoComplete="off"
      maxLength={extra.maxLength}
      inputMode={extra.inputMode}
      isDisabled={saving}
      validationBehavior="aria"
      isRequired
      isInvalid={!!errors[field]}
      errorMessage={errors[field] ? t(errors[field]!) : undefined}
    />
  );
  return (
    <EditorCard
      title={
        trunk
          ? t('voiceEdge.trunks.editTitle', { name: trunk.name })
          : t('voiceEdge.trunks.addTitle')
      }
      focusKey={trunk?.id ?? 'new-trunk'}
    >
      <form
        className="editor-grid"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void run(
            validateTrunkDraft(draft, isNew),
            () =>
              trunk
                ? api.updateVoiceEdgeTrunk(trunk.id, trunkBody(draft, trunk.revision))
                : api.createVoiceEdgeTrunk(trunkBody(draft)),
            (next) => onSaved(next, t('voiceEdge.trunks.saved', { name: draft.name.trim() })),
          );
        }}
      >
        {isNew ? (
          text('id', { description: t('voiceEdge.trunkForm.idHint'), maxLength: 64 })
        ) : (
          <ReadOnlyValue label={t('voiceEdge.trunkForm.id')} value={trunk.id} />
        )}
        {text('name', { maxLength: 100 })}
        {text('provider', { description: t('voiceEdge.trunkForm.providerHint'), maxLength: 100 })}
        <Select
          id={TRUNK_FIELDS.tenantId}
          label={t('voiceEdge.trunkForm.owner')}
          description={t('voiceEdge.trunkForm.ownerHint')}
          selectedKey={draft.tenantId || 'shared'}
          onSelectionChange={(key) => change('tenantId', key === 'shared' ? '' : String(key ?? ''))}
          isDisabled={saving}
          validationBehavior="aria"
          isInvalid={!!errors.tenantId}
          errorMessage={errors.tenantId ? t(errors.tenantId) : undefined}
          options={[
            { id: 'shared', label: t('voiceEdge.trunks.shared') },
            ...tenants.map((tenant) => ({ id: tenant.tenantId, label: tenantLabel(tenant, '') })),
          ]}
        />
        {text('sourceIp', { description: t('voiceEdge.trunkForm.sourceIpHint'), maxLength: 45 })}
        {text('host', { description: t('voiceEdge.trunkForm.hostHint'), maxLength: 253 })}
        {text('port', { maxLength: 5, inputMode: 'numeric' })}
        <Select
          id={TRUNK_FIELDS.transport}
          label={t('voiceEdge.trunkForm.transport')}
          selectedKey={draft.transport}
          onSelectionChange={(key) => change('transport', key === 'tcp' ? 'tcp' : 'udp')}
          isDisabled={saving}
          options={[
            { id: 'udp', label: 'UDP' },
            { id: 'tcp', label: 'TCP' },
          ]}
        />
        <div className="span-all">
          <Checkbox
            isSelected={draft.enabled}
            onChange={(value) => change('enabled', value)}
            isDisabled={saving}
          >
            {t('voiceEdge.trunkForm.enabled')}
          </Checkbox>
          <p className="muted small">{t('voiceEdge.trunkForm.enabledHint')}</p>
        </div>
        <div className="span-all">
          <ReasonField
            id={TRUNK_FIELDS.reason}
            value={draft.reason}
            onChange={(value) => change('reason', value)}
            error={errors.reason}
            disabled={saving}
          />
        </div>
        <div className="span-all">
          {saveError ? <ErrorAlert error={saveError} /> : null}
          <EditorActions
            saving={saving}
            onCancel={onCancel}
            {...(trunk
              ? {
                  removal: {
                    allowed: canRemoveTrunk(trunk),
                    hint: 'voiceEdge.trunks.removeHint' as MessageKey,
                    title: t('voiceEdge.trunks.removeTitle', { name: trunk.name }),
                    confirmLabel: t('voiceEdge.trunks.removeNow'),
                    onRemove: () => {
                      void run(
                        draft.reason.trim().length < 3
                          ? { reason: 'voiceEdge.invalid.reason' }
                          : {},
                        () =>
                          api.removeVoiceEdgeTrunk(trunk.id, {
                            reason: draft.reason.trim(),
                            expectedRevision: trunk.revision,
                          }),
                        (next) =>
                          onSaved(next, t('voiceEdge.trunks.removed', { name: trunk.name })),
                      );
                    },
                  },
                }
              : {})}
          />
        </div>
      </form>
    </EditorCard>
  );
}

const NUMBER_FIELDS = {
  e164: 'edge-number-e164',
  tenantId: 'edge-number-tenant',
  trunkId: 'edge-number-trunk',
  routeCode: 'edge-number-route-code',
  enabled: 'edge-number-enabled',
  reason: 'edge-number-reason',
} as const;

function NumberEditor({
  api,
  overview,
  number,
  onSaved,
  onCancel,
}: {
  api: PlatformApi;
  overview: VoiceEdgeOverview;
  number?: VoiceEdgeNumber;
  onSaved: Saved;
  onCancel: () => void;
}) {
  const { t } = usePlatformText();
  const [draft, setDraft] = useState<NumberDraft>(() =>
    number ? numberDraft(number) : EMPTY_NUMBER,
  );
  useReportDirty(draft);
  const { errors, saveError, saving, run, clear } = useEditorSave(NUMBER_FIELDS);
  const change = <K extends keyof NumberDraft>(field: K, value: NumberDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    clear(field === 'routeKind' ? 'routeCode' : field);
  };
  const isNew = !number;
  const tenants = overview.tenants.flatMap((item) => (item.tenant ? [item.tenant] : []));
  const trunks = draft.tenantId ? trunksForTenant(overview.trunks, draft.tenantId) : [];
  const needsCode = draft.routeKind === 'MANAGED_QUEUE' || draft.routeKind === 'PHONE';
  return (
    <EditorCard
      title={
        number
          ? t('voiceEdge.numbers.editTitle', { number: number.e164 })
          : t('voiceEdge.numbers.addTitle')
      }
      focusKey={number?.e164 ?? 'new-number'}
    >
      {tenants.length === 0 || overview.trunks.length === 0 ? (
        <p className="callout info">{t('voiceEdge.numbers.needsSetup')}</p>
      ) : null}
      <form
        className="editor-grid"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void run(
            validateNumberDraft(draft, isNew, overview.trunks),
            () =>
              number
                ? api.updateVoiceEdgeNumber(number.e164, numberBody(draft, number.revision))
                : api.createVoiceEdgeNumber(numberBody(draft)),
            (next) =>
              onSaved(
                next,
                t('voiceEdge.numbers.saved', {
                  number: number?.e164 ?? draft.e164.replace(/[\s-]/g, ''),
                }),
              ),
          );
        }}
      >
        {isNew ? (
          <TextField
            id={NUMBER_FIELDS.e164}
            label={t('voiceEdge.numberForm.e164')}
            description={t('voiceEdge.numberForm.e164Hint')}
            value={draft.e164}
            onChange={(value) => change('e164', value)}
            inputMode="tel"
            autoComplete="off"
            maxLength={24}
            isDisabled={saving}
            validationBehavior="aria"
            isRequired
            isInvalid={!!errors.e164}
            errorMessage={errors.e164 ? t(errors.e164) : undefined}
          />
        ) : (
          <ReadOnlyValue label={t('voiceEdge.numberForm.e164')} value={number.e164} />
        )}
        <Select
          id={NUMBER_FIELDS.tenantId}
          label={t('voiceEdge.numberForm.tenant')}
          description={t('voiceEdge.numberForm.tenantHint')}
          selectedKey={draft.tenantId || null}
          onSelectionChange={(key) => {
            const tenantId = String(key ?? '');
            change('tenantId', tenantId);
            // a trunk that the new tenant may not use is cleared, so the choice is made again
            if (
              !trunksForTenant(overview.trunks, tenantId).some((item) => item.id === draft.trunkId)
            )
              change('trunkId', '');
          }}
          isDisabled={saving}
          validationBehavior="aria"
          isRequired
          isInvalid={!!errors.tenantId}
          errorMessage={errors.tenantId ? t(errors.tenantId) : undefined}
          options={tenants.map((tenant) => ({
            id: tenant.tenantId,
            label: tenantLabel(tenant, ''),
          }))}
        />
        <Select
          id={NUMBER_FIELDS.trunkId}
          label={t('voiceEdge.numberForm.trunk')}
          description={t('voiceEdge.numberForm.trunkHint')}
          selectedKey={draft.trunkId || null}
          onSelectionChange={(key) => change('trunkId', String(key ?? ''))}
          isDisabled={saving || !draft.tenantId}
          validationBehavior="aria"
          isRequired
          isInvalid={!!errors.trunkId}
          errorMessage={errors.trunkId ? t(errors.trunkId) : undefined}
          options={trunks.map((trunk) => ({
            id: trunk.id,
            label: `${trunk.name} · ${trunk.provider || trunk.id}${trunk.tenant ? '' : ` (${t('voiceEdge.trunks.shared')})`}${trunk.enabled ? '' : ` · ${t('voiceEdge.off')}`}`,
          }))}
        />
        <Select
          label={t('voiceEdge.numberForm.route')}
          description={t('voiceEdge.numberForm.routeHint')}
          selectedKey={draft.routeKind}
          isDisabled={saving}
          onSelectionChange={(key) =>
            change(
              'routeKind',
              VOICE_EDGE_ROUTE_KINDS.find((kind) => kind === key) ?? 'DIRECT_QUEUE',
            )
          }
          options={VOICE_EDGE_ROUTE_KINDS.map((kind) => ({
            id: kind,
            label: t(ROUTE_KIND_LABELS[kind]),
          }))}
        />
        {needsCode ? (
          <TextField
            id={NUMBER_FIELDS.routeCode}
            label={
              draft.routeKind === 'PHONE'
                ? t('voiceEdge.numberForm.phoneCode')
                : t('voiceEdge.numberForm.managedCode')
            }
            description={
              draft.routeKind === 'PHONE'
                ? t('voiceEdge.numberForm.phoneCodeHint')
                : t('voiceEdge.numberForm.managedCodeHint')
            }
            value={draft.routeCode}
            onChange={(value) => change('routeCode', value)}
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            isDisabled={saving}
            validationBehavior="aria"
            isRequired
            isInvalid={!!errors.routeCode}
            errorMessage={errors.routeCode ? t(errors.routeCode) : undefined}
          />
        ) : null}
        <div className="span-all">
          <Checkbox
            isSelected={draft.enabled}
            onChange={(value) => change('enabled', value)}
            isDisabled={saving}
          >
            {t('voiceEdge.numberForm.enabled')}
          </Checkbox>
          <p className="muted small">{t('voiceEdge.numberForm.enabledHint')}</p>
        </div>
        <div className="span-all">
          <ReasonField
            id={NUMBER_FIELDS.reason}
            value={draft.reason}
            onChange={(value) => change('reason', value)}
            error={errors.reason}
            disabled={saving}
          />
        </div>
        <div className="span-all">
          {saveError ? <ErrorAlert error={saveError} /> : null}
          <EditorActions
            saving={saving}
            onCancel={onCancel}
            {...(number
              ? {
                  removal: {
                    allowed: !number.enabled,
                    hint: 'voiceEdge.numbers.removeHint' as MessageKey,
                    title: t('voiceEdge.numbers.removeTitle', { number: number.e164 }),
                    confirmLabel: t('voiceEdge.numbers.removeNow'),
                    onRemove: () => {
                      void run(
                        draft.reason.trim().length < 3
                          ? { reason: 'voiceEdge.invalid.reason' }
                          : {},
                        () =>
                          api.removeVoiceEdgeNumber(number.e164, {
                            reason: draft.reason.trim(),
                            expectedRevision: number.revision,
                          }),
                        (next) =>
                          onSaved(next, t('voiceEdge.numbers.removed', { number: number.e164 })),
                      );
                    },
                  },
                }
              : {})}
          />
        </div>
      </form>
    </EditorCard>
  );
}
