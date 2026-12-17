import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  useShellPageNav,
  Button,
  TextField,
  Select,
  Table,
  TableHeader,
  Column,
  TableBody,
  Row,
  Cell,
  Tabs,
  TabList,
  Tab,
  TabPanel,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import {
  CatalogApiError,
  type CatalogApi,
  type CatalogItem,
  type CatalogKind,
  type Capabilities,
} from './api.js';
import './voice-routing.css';
import { ConfigPanel } from './config-panel.js';
import { COPY_STEPS, forgetCopyProgress, readCopyProgress } from './copy-progress.js';
import { CopyQueue } from './copy-queue.js';
import { useFocusAfterRender } from './use-focus-after-render.js';
import { DistributionPanel } from './distribution-panel.js';
import { AfterWorkPanel } from './after-work-panel.js';
import { HoursPanel } from './hours-panel.js';
import { TransfersPanel } from './transfers-panel.js';
import { RecordingPanel } from './recording-panel.js';
import { businessHoursError } from '../business-hours/model.js';
import { useLoad } from '../dispositions/common.js';
import { dispositionsError } from '../dispositions/model.js';
interface Props {
  api: CatalogApi;
  identityKey: string;
  onSignIn?: () => void;
  kind: CatalogKind;
  onKindSelect: (kind: CatalogKind) => void;
  suppressFallbackNav?: boolean;
}
export function VoiceRouting(props: Props) {
  return <CatalogSession key={`${props.identityKey}:${props.kind}`} {...props} />;
}
function CatalogSession({
  api,
  onSignIn,
  identityKey,
  kind,
  onKindSelect,
  suppressFallbackNav,
}: Props) {
  const pagesInShell = useShellPageNav();
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as (key: string, options?: Record<string, unknown>) => string;
  const tokens = useShellTokens();
  const initial = new URL(window.location.href);
  const pendingKey = `dc:voice-catalog:pending:${identityKey}:${kind}`;
  const [detailId, setDetailId] = useState(initial.searchParams.get('resource'));
  const [items, setItems] = useState<CatalogItem[]>([]),
    [detail, setDetail] = useState<CatalogItem>();
  const [cursor, setCursor] = useState<string | null>(null),
    [caps, setCaps] = useState<Capabilities>(),
    [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState<string>(),
    [saving, setSaving] = useState(false),
    [saved, setSaved] = useState(false);
  const [revisionMoved, setRevisionMoved] = useState<{ from: number; to: number }>();
  // AM2.2: what Agents record after the calls of this queue; a deployment without dispositions has no such tab
  const [copying, setCopying] = useState(false);
  const [copyRunning, setCopyRunning] = useState(false);
  // a copy that was left half made says so on its own page
  const [halfMade, setHalfMade] = useState(() =>
    detailId ? readCopyProgress(identityKey, detailId) : undefined,
  );
  const opened = useRef<string | undefined>(undefined);
  const copyButton = useRef<HTMLDivElement>(null);
  const focusLater = useFocusAfterRender();
  const managedQueue =
    kind === 'queues' && detail && !detail.legacy && detail.voiceConfigVersion === 1
      ? detail.id
      : undefined;
  const [afterWork, reloadAfterWork] = useLoad(
    async () => (managedQueue ? await api.dispositions?.list() : undefined),
    managedQueue ?? '',
  );
  const binding = afterWork.data?.queues.find((entry) => entry.queueId === managedQueue);
  // a tab that offered to retry stays while it loads, or the page would jump to the first tab
  const retriedAfterWork = useRef(false);
  const showAfterWork =
    !!binding ||
    (afterWork.status === 'loading' && retriedAfterWork.current) ||
    (afterWork.status === 'failed' && dispositionsError(afterWork.error).key !== 'UNAVAILABLE');
  // AM2.3: the schedules the queue may follow; an API without queue hours or business hours has no such tab
  const [schedules, reloadSchedules] = useLoad(
    async () => (managedQueue ? await api.businessHours?.list() : undefined),
    managedQueue ?? '',
  );
  const retriedSchedules = useRef(false);
  const showHours =
    !!detail?.hours &&
    (!!schedules.data ||
      (schedules.status === 'loading' && retriedSchedules.current) ||
      (schedules.status === 'failed' && businessHoursError(schedules.error).key !== 'UNAVAILABLE'));
  const [name, setName] = useState(''),
    [teamId, setTeamId] = useState(''),
    [code, setCode] = useState('');
  const [pending, setPending] = useState<
    | {
        commandId: string;
        name: string;
        teamId: string;
        code?: string;
      }
    | undefined
  >(() => {
    try {
      const commandId = window.sessionStorage.getItem(pendingKey);
      if (commandId && /^[0-9a-f-]{36}$/.test(commandId))
        return { commandId, name: '', teamId: '' };
    } catch {
      /* storage disabled: keep the intent in the page's memory */
    }
    return undefined;
  });
  function remember(commandId: string | undefined) {
    try {
      if (commandId) window.sessionStorage.setItem(pendingKey, commandId);
      else window.sessionStorage.removeItem(pendingKey);
    } catch {
      /* do not store the name or payload in storage */
    }
  }
  const active = useRef(true),
    generation = useRef(0);
  const message = (failure: unknown) =>
    failure instanceof CatalogApiError
      ? failure.status === 401
        ? 'UNAUTHORIZED'
        : failure.status === 403
          ? 'FORBIDDEN'
          : failure.code
      : 'FAILED';
  const load = useCallback(
    async (more?: string) => {
      const gen = ++generation.current;
      setLoading(true);
      setError(undefined);
      try {
        const [cap, ts, list, result] = await Promise.all([
          api.capabilities(),
          api.teams(),
          api.list(kind, more),
          detailId ? api.detail(kind, detailId) : Promise.resolve(undefined),
        ]);
        if (!active.current || gen !== generation.current) return;
        setCaps(cap);
        setTeams(ts.items);
        setItems((old) => (more ? [...old, ...list.items] : list.items));
        setCursor(list.nextCursor);
        setDetail(result);
      } catch (e) {
        if (active.current && gen === generation.current) {
          setError(message(e));
          if (e instanceof CatalogApiError && [401, 403].includes(e.status)) {
            setItems([]);
            setCaps(undefined);
            setTeams([]);
            setDetail(undefined);
            setCursor(null);
          }
        }
      } finally {
        if (active.current && gen === generation.current) setLoading(false);
      }
    },
    [api, kind, detailId],
  );
  useEffect(() => {
    active.current = true;
    void load();
    return () => {
      active.current = false;
      ++generation.current;
    };
  }, [load]);
  // the form went away with the queue it copied: continue at the name of the copy
  useEffect(() => {
    if (!detail || opened.current !== detail.id) return;
    opened.current = undefined;
    document.getElementById('voice-queue-name')?.focus();
  }, [detail]);
  function open(id?: string) {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set('resource', id);
    else url.searchParams.delete('resource');
    window.history.replaceState(null, '', url);
    setDetailId(id ?? null);
    setDetail(undefined);
    setCopying(false);
    setCopyRunning(false);
    setHalfMade(id ? readCopyProgress(identityKey, id) : undefined);
  }
  async function readback(item: CatalogItem) {
    if (!active.current) return;
    const result = await api.detail(kind, item.id);
    if (!active.current) return;
    setDetail(result);
    setDetailId(item.id);
    const url = new URL(window.location.href);
    url.searchParams.set('resource', item.id);
    window.history.replaceState(null, '', url);
    remember(undefined);
    setPending(undefined);
    setSaved(true);
    setName('');
    setCode('');
  }
  async function create() {
    if (saving || pending) return;
    const normalized = name.trim().replace(/\s+/gu, ' ');
    if (
      !teamId ||
      /[\p{Cc}\p{Cf}]/u.test(name) ||
      !normalized ||
      Array.from(normalized).length > 120 ||
      (kind === 'skills' && !/^[A-Z][A-Z0-9_]{1,39}$/.test(code))
    ) {
      setError('VALIDATION_FAILED');
      return;
    }
    const intent = {
      commandId: crypto.randomUUID(),
      name: normalized,
      teamId,
      ...(kind === 'skills' ? { code } : {}),
    };
    remember(intent.commandId);
    setSaving(true);
    setPending(intent);
    setError(undefined);
    setSaved(false);
    let accepted = false;
    try {
      const result = await api.create(kind, intent);
      accepted = true;
      await readback(result);
    } catch (e) {
      if (active.current) {
        const definite =
          !accepted &&
          e instanceof CatalogApiError &&
          ((e.status < 500 && e.status !== 401 && e.status !== 408) ||
            (e.status === 503 &&
              ['RESOURCE_POLICY_NOT_READY', 'CAPABILITY_NOT_READY'].includes(e.code)));
        setError(message(e));
        if (definite) {
          remember(undefined);
          setPending(undefined);
        }
      }
    } finally {
      if (active.current) setSaving(false);
    }
  }
  async function recover() {
    if (!pending || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      const receipt = await api.command(pending.commandId);
      await readback(receipt.result);
    } catch (e) {
      if (active.current) setError(message(e));
    } finally {
      if (active.current) setSaving(false);
    }
  }
  if (!tokens) return null;
  const capKey = kind === 'queues' ? 'voiceQueues' : 'skills';
  const quota = caps?.limits?.[capKey];
  const quotaReached = !!quota && quota.used >= quota.limit;
  return (
    <section className="vr-root" aria-busy={loading || saving}>
      <h1 id="voice-catalog-title" tabIndex={-1}>
        {t('title')}
      </h1>
      {!pagesInShell && !suppressFallbackNav ? (
        <nav aria-label={t('catalog')}>
          {(['queues', 'skills'] as const).map((page) => (
            <button
              key={page}
              type="button"
              aria-current={kind === page ? 'page' : undefined}
              onClick={() => onKindSelect(page)}
            >
              {t(page)}
            </button>
          ))}
        </nav>
      ) : null}
      <h2>{t(kind)}</h2>
      <p>{t('inactiveNotice')}</p>
      {loading ? <p role="status">{t('loading')}</p> : null}
      {error ? (
        <section role="alert">
          <p>{t(`errors.${error}`, { defaultValue: t('errors.FAILED') })}</p>
          {error === 'UNAUTHORIZED' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          <Button onPress={() => void load()} isDisabled={saving}>
            {t('retry')}
          </Button>
        </section>
      ) : null}
      {caps ? (
        <p>
          {t('policy', {
            revision: caps.policyRevision ?? t('unavailable'),
            source: caps.sourceKind
              ? t(`sources.${caps.sourceKind}`, { defaultValue: t('unavailable') })
              : t('unavailable'),
          })}
        </p>
      ) : null}
      {quota ? <p>{t('quota', quota)}</p> : null}
      {caps && !caps.configuration.ready ? (
        <p role="status">
          {caps.configuration.reasons
            .map((r) => t(`errors.${r}`, { defaultValue: t('errors.FAILED') }))
            .join(' ')}
        </p>
      ) : null}
      {pending ? (
        <section role="status">
          <p>{saving ? t('saving') : t('unknown')}</p>
          <Button isDisabled={saving} onPress={() => void recover()}>
            {t('checkResult')}
          </Button>
        </section>
      ) : null}
      {saved ? <p role="status">{t('saved')}</p> : null}
      {detail ? (
        <article>
          <h3
            id="voice-queue-name"
            tabIndex={-1}
            aria-describedby={halfMade && !copying ? 'voice-queue-half-made' : undefined}
          >
            {detail.name}
          </h3>
          {halfMade && !copying && managedQueue && caps?.canWrite ? (
            <div id="voice-queue-half-made" className="vr-warning vr-copy">
              <p>
                {t('copy.incomplete', {
                  parts: COPY_STEPS.filter(
                    (step) => step !== 'create' && !halfMade.done.includes(step),
                  )
                    .map((step) => t(`copy.parts.${step}`))
                    .join(', '),
                })}
              </p>
              <div className="vr-actions">
                <Button variant="primary" onPress={() => setCopying(true)}>
                  {t('copy.resumeTitle')}
                </Button>
                <Button
                  onPress={() => {
                    forgetCopyProgress(identityKey, detail.id);
                    setHalfMade(undefined);
                    document.getElementById('voice-queue-name')?.focus();
                  }}
                >
                  {t('copy.byHand')}
                </Button>
              </div>
            </div>
          ) : null}
          <div className="vr-meta">
            <p>
              {t('resourceId')}: {detail.id}
            </p>
            <p>
              {t('team')}:{' '}
              {teams.find((team) => team.id === detail.teamId)?.name ?? t('unavailable')}
            </p>
            <p>
              {t('revision')}: {detail.configRevision ?? detail.revision}
            </p>
            {detail.code ? (
              <p>
                {t('code')}: {detail.code}
              </p>
            ) : null}
            <p>{detail.legacy ? t('legacy') : t('managed')}</p>
            {kind === 'queues' ? <p>{t(detail.isActive ? 'active' : 'inactive')}</p> : null}
          </div>
          {kind === 'queues' && !detail.legacy && detail.voiceConfigVersion === 1 && api.config ? (
            <Tabs>
              <TabList aria-label={t('tabs.label')}>
                <Tab id="general">{t('tabs.general')}</Tab>
                {detail.distribution ? <Tab id="distribution">{t('tabs.distribution')}</Tab> : null}
                {showHours ? <Tab id="hours">{t('tabs.hours')}</Tab> : null}
                <Tab id="recording">{t('tabs.recording')}</Tab>
                {detail.transfers ? <Tab id="transfers">{t('tabs.transfers')}</Tab> : null}
                {showAfterWork ? <Tab id="after-work">{t('tabs.afterWork')}</Tab> : null}
              </TabList>
              {/* both panels stay mounted, so a draft in one tab survives a look at the other */}
              <TabPanel id="general" className="vr-panel" shouldForceMount>
                <ConfigPanel
                  api={api.config}
                  identityKey={identityKey}
                  mode="requirements"
                  queue={detail}
                  onQueueRead={setDetail}
                  revisionMoved={revisionMoved}
                />
              </TabPanel>
              {detail.distribution ? (
                <TabPanel id="distribution" className="vr-panel" shouldForceMount>
                  <DistributionPanel
                    api={api.config}
                    identityKey={identityKey}
                    queue={detail}
                    distribution={detail.distribution}
                    onSaved={(queue, from) => {
                      setDetail(queue);
                      if (queue.configRevision)
                        setRevisionMoved({ from, to: queue.configRevision });
                    }}
                    onRead={setDetail}
                  />
                </TabPanel>
              ) : null}
              {showHours && detail.hours ? (
                <TabPanel id="hours" className="vr-panel" shouldForceMount>
                  {schedules.data ? (
                    <HoursPanel
                      api={api.config}
                      identityKey={identityKey}
                      queue={detail}
                      hours={detail.hours}
                      list={schedules.data}
                      listStatus={schedules.status}
                      focusOnMount={retriedSchedules.current}
                      reloadSchedules={reloadSchedules}
                      onSaved={(queue, from) => {
                        setDetail(queue);
                        if (queue.configRevision)
                          setRevisionMoved({ from, to: queue.configRevision });
                      }}
                      onRead={setDetail}
                    />
                  ) : (
                    <div className="vr-error" role="alert">
                      <p>{t('hours.loadFailed')}</p>
                      <Button
                        onPress={() => {
                          retriedSchedules.current = true;
                          reloadSchedules();
                        }}
                        isPending={schedules.status === 'loading'}
                      >
                        {t('retry')}
                      </Button>
                    </div>
                  )}
                </TabPanel>
              ) : null}
              <TabPanel id="recording" className="vr-panel" shouldForceMount>
                <RecordingPanel
                  api={api.config}
                  identityKey={identityKey}
                  queue={detail}
                  onSaved={(queue, from) => {
                    setDetail(queue);
                    if (queue.configRevision) setRevisionMoved({ from, to: queue.configRevision });
                  }}
                  onRead={setDetail}
                />
              </TabPanel>
              {detail.transfers ? (
                <TabPanel id="transfers" className="vr-panel" shouldForceMount>
                  <TransfersPanel
                    api={api.config}
                    identityKey={identityKey}
                    queue={detail}
                    transfers={detail.transfers}
                    teams={teams}
                    onSaved={(queue, from) => {
                      setDetail(queue);
                      if (queue.configRevision)
                        setRevisionMoved({ from, to: queue.configRevision });
                    }}
                    onRead={setDetail}
                  />
                </TabPanel>
              ) : null}
              {showAfterWork ? (
                <TabPanel id="after-work" className="vr-panel" shouldForceMount>
                  {api.dispositions && afterWork.data && binding ? (
                    <AfterWorkPanel
                      key={binding.queueId}
                      api={api.dispositions}
                      list={afterWork.data}
                      binding={binding}
                      reload={reloadAfterWork}
                      loading={afterWork.status === 'loading'}
                      loadFailed={afterWork.status === 'failed'}
                    />
                  ) : (
                    <div className="vr-error" role="alert">
                      <p>{t('afterWork.loadFailed')}</p>
                      <Button
                        onPress={() => {
                          retriedAfterWork.current = true;
                          reloadAfterWork();
                        }}
                        isPending={afterWork.status === 'loading'}
                      >
                        {t('retry')}
                      </Button>
                    </div>
                  )}
                </TabPanel>
              ) : null}
            </Tabs>
          ) : null}
          {copying && managedQueue && api.config && caps ? (
            <CopyQueue
              api={api}
              config={api.config}
              identityKey={identityKey}
              source={detail}
              {...(halfMade ? { resume: halfMade } : {})}
              teams={teams}
              capabilities={caps}
              onRunning={setCopyRunning}
              onOpen={(copyId) => {
                opened.current = copyId;
                open(copyId);
              }}
              onComplete={() => {
                // the tabs still show the values from before
                api.detail(kind, detail.id).then(
                  (latest) => {
                    if (active.current) setDetail(latest);
                  },
                  () => undefined,
                );
              }}
              onClose={() => {
                setCopying(false);
                setHalfMade(readCopyProgress(identityKey, detail.id));
                focusLater(
                  () =>
                    copyButton.current?.querySelector('button') ??
                    document.getElementById('voice-queue-name'),
                );
              }}
            />
          ) : null}
          <div ref={copyButton} className="vr-actions">
            {/* a copy that is not finished is completed first: the form would go on with that one */}
            {managedQueue && api.config && caps?.canWrite && !copying && !halfMade ? (
              <Button
                onPress={() => setCopying(true)}
                isDisabled={!caps.configuration.ready || quotaReached}
              >
                {t('copy.open')}
              </Button>
            ) : null}
            <Button onPress={() => open()} isDisabled={copyRunning}>
              {t('back')}
            </Button>
          </div>
          {managedQueue && caps?.canWrite && !copying && !halfMade && quotaReached ? (
            <p className="vr-hint">{t('copy.quota', { limit: quota?.limit })}</p>
          ) : null}
        </article>
      ) : null}
      {!detailId ? (
        <>
          {caps?.canWrite ? (
            <section aria-label={t('create')} className="vr-form">
              <TextField
                label={t('name')}
                value={name}
                onChange={setName}
                isDisabled={saving || !!pending}
              />
              {kind === 'skills' ? (
                <TextField
                  label={t('code')}
                  value={code}
                  onChange={setCode}
                  isDisabled={saving || !!pending}
                />
              ) : null}
              <Select
                label={t('team')}
                selectedKey={teamId || null}
                onSelectionChange={(key) => setTeamId(String(key ?? ''))}
                placeholder={t('chooseTeam')}
                options={teams.map((team) => ({ id: team.id, label: team.name }))}
                isDisabled={saving || !!pending}
              />
              <Button
                onPress={() => void create()}
                isDisabled={
                  saving ||
                  !!pending ||
                  loading ||
                  !caps.configuration.ready ||
                  (!!quota && quota.used >= quota.limit)
                }
              >
                {t('create')}
              </Button>
            </section>
          ) : caps ? (
            <p>{t('readOnly')}</p>
          ) : null}
          {!loading && items.length === 0 ? <p>{t('empty')}</p> : null}
          {items.length ? (
            <Table aria-label={t('catalog')}>
              <TableHeader>
                <Column isRowHeader>{t('name')}</Column>
                <Column>{t('team')}</Column>
                <Column>{t('state')}</Column>
                <Column>{t('open')}</Column>
              </TableHeader>
              <TableBody>
                {items.map((item) => (
                  <Row key={item.id} id={item.id}>
                    <Cell>{item.name}</Cell>
                    <Cell>
                      {teams.find((team) => team.id === item.teamId)?.name ?? t('unavailable')}
                    </Cell>
                    <Cell>{item.legacy ? t('legacy') : t('managed')}</Cell>
                    <Cell>
                      <Button onPress={() => open(item.id)}>
                        {t('openResource', { name: item.name })}
                      </Button>
                    </Cell>
                  </Row>
                ))}
              </TableBody>
            </Table>
          ) : null}
          {cursor ? (
            <Button isDisabled={loading} onPress={() => void load(cursor)}>
              {t('more')}
            </Button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
