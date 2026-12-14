/**
 * #1073 "Shift schedules" for the Admin: the schedules of each site, and one schedule as a grid of agents by
 * days where the Admin paints shift templates by hand, sees the rules that break, and publishes.
 *
 * Painting is local until "Save changes" sends one batch; the API stores the shape of each template with the
 * assignment and answers the rules that break now. Publishing is refused while any rule breaks.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  SearchField,
  Select,
  Switch,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import {
  WfmApiError,
  type AssignableAgent,
  type Schedule,
  type ScheduleDetail,
  type ScheduleStaffing,
  type ScheduleStaffingDay,
  type ShiftTemplate,
  type Site,
  type Violation,
  type WfmApi,
} from '@d-contact/agent-pages/wfm/model';
import { ListSkeleton, LoadAlert, useLoad } from '@d-contact/agent-pages/wfm';
import {
  ASSIGNMENT_BATCH_MAX,
  SCHEDULE_MAX_DAYS,
  addDays,
  assignmentGrid,
  cellKey,
  coverageTone,
  hoursText,
  minuteLabel,
  pendingList,
  periodDays,
  shiftBand,
  shiftWindow,
  staffingHidden,
  timeOffOn,
  violationsByCell,
  weekday,
  wfmErrorKey,
  withChange,
  type PendingChanges,
  type WfmErrorKey,
} from '@d-contact/agent-pages/wfm/model';
import '@d-contact/agent-pages/wfm.css';

interface Props {
  api: WfmApi;
  onSignIn?: () => void;
}

const TOAST_MS = 5000;
const ALL = '__all__';
const CLEAR = '__clear__';

export function WfmSchedulesPage({ api, onSignIn }: Props) {
  const ready = useShellTokens();
  const [opened, setOpened] = useState<string | null>(null);
  const [sites, reloadSites] = useLoad(() => api.sites(), 'sites');
  const listHeading = useRef<HTMLHeadingElement>(null);
  if (!ready) return null;
  if (opened)
    return (
      <ScheduleEditor
        api={api}
        scheduleId={opened}
        sites={sites.data?.items ?? []}
        onSignIn={onSignIn}
        onBack={() => {
          setOpened(null);
          requestAnimationFrame(() => listHeading.current?.focus());
        }}
      />
    );
  return (
    <ScheduleList
      api={api}
      sites={sites}
      reloadSites={reloadSites}
      headingRef={listHeading}
      onOpen={setOpened}
      onSignIn={onSignIn}
    />
  );
}

function StatusBadge({ schedule }: { schedule: Schedule }) {
  const { t } = useTranslation('wfm');
  if (schedule.status === 'DRAFT')
    return <Badge tone="neutral">{t('schedules.status.draft')}</Badge>;
  if (schedule.hasUnpublishedChanges)
    return <Badge tone="attention">{t('schedules.status.changed')}</Badge>;
  return <Badge tone="success">{t('schedules.status.published')}</Badge>;
}

function ScheduleList({
  api,
  sites,
  reloadSites,
  headingRef,
  onOpen,
  onSignIn,
}: {
  api: WfmApi;
  sites: ReturnType<typeof useLoad<{ items: Site[] }>>[0];
  reloadSites(): void;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onOpen(id: string): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const [siteFilter, setSiteFilter] = useState(ALL);
  const [schedules, reload] = useLoad(
    () => api.schedules(siteFilter === ALL ? undefined : siteFilter),
    `schedules:${siteFilter}`,
  );
  const [creating, setCreating] = useState(false);
  const siteList = sites.data?.items ?? [];
  const siteName = (id: string) => siteList.find((site) => site.id === id)?.name ?? '—';
  const date = (value: string) =>
    new Date(`${value}T00:00:00Z`).toLocaleDateString(locale, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const items = schedules.data?.items ?? [];
  // one banner for whatever failed; without permission there is nothing else to show
  const failure =
    sites.status === 'failed'
      ? sites.error
      : schedules.status === 'failed'
        ? schedules.error
        : undefined;
  const retry = () => {
    if (sites.status === 'failed') reloadSites();
    if (schedules.status === 'failed') reload();
  };
  if (failure instanceof WfmApiError && failure.status === 403)
    return (
      <main className="wfm-root">
        <header className="wfm-head">
          <h1 ref={headingRef} tabIndex={-1}>
            {t('schedules.title')}
          </h1>
        </header>
        <LoadAlert error={failure} onRetry={retry} onSignIn={onSignIn} />
      </main>
    );
  return (
    <main className="wfm-root">
      <header className="wfm-head">
        <h1 ref={headingRef} tabIndex={-1}>
          {t('schedules.title')}
        </h1>
        <p className="wfm-muted">{t('schedules.scope')}</p>
      </header>
      <div className="wfm-toolbar">
        <Select
          className="wfm-filter-select"
          label={t('schedules.site')}
          options={[
            { id: ALL, label: t('schedules.allSites') },
            ...siteList.map((site) => ({ id: site.id, label: site.name })),
          ]}
          selectedKey={siteFilter}
          onSelectionChange={(key) => setSiteFilter(String(key))}
        />
        <Button
          variant="primary"
          isDisabled={!siteList.some((site) => site.isActive)}
          onPress={() => setCreating(true)}
        >
          {t('schedules.create')}
        </Button>
      </div>
      {failure ? <LoadAlert error={failure} onRetry={retry} onSignIn={onSignIn} /> : null}
      {sites.status === 'ready' && !siteList.some((site) => site.isActive) ? (
        <p className="wfm-empty">{t('schedules.noSites')}</p>
      ) : null}
      {schedules.status === 'loading' && !schedules.data ? (
        <ListSkeleton label={t('loading')} />
      ) : null}
      {schedules.status === 'ready' && items.length === 0 ? (
        <p className="wfm-empty">{t('schedules.empty')}</p>
      ) : null}
      {items.length > 0 ? (
        <div className="wfm-scroll" data-stale={schedules.status === 'loading' || undefined}>
          <Table aria-label={t('schedules.list')}>
            <TableHeader>
              <Column isRowHeader>{t('schedules.name')}</Column>
              <Column>{t('schedules.site')}</Column>
              <Column>{t('schedules.period')}</Column>
              <Column>{t('schedules.statusLabel')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((schedule) => (
                <Row key={schedule.id} id={schedule.id}>
                  <Cell>
                    <span className="wfm-wrap">{schedule.name}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">{siteName(schedule.siteId)}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-nowrap">
                      {t('schedules.range', {
                        from: date(schedule.periodStart),
                        to: date(schedule.periodEnd),
                      })}
                    </span>
                  </Cell>
                  <Cell>
                    <StatusBadge schedule={schedule} />
                  </Cell>
                  <Cell>
                    <Button
                      size="sm"
                      aria-label={t('schedules.openItem', { name: schedule.name })}
                      onPress={() => onOpen(schedule.id)}
                    >
                      {t('schedules.open')}
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {creating ? (
        <CreateScheduleDialog
          api={api}
          sites={siteList.filter((site) => site.isActive)}
          defaultSite={siteFilter === ALL ? undefined : siteFilter}
          onClose={(created) => {
            setCreating(false);
            if (created) onOpen(created.id);
          }}
        />
      ) : null}
    </main>
  );
}

/** the next Monday on the calendar of the browser */
function nextMonday(): string {
  const today = new Date();
  const local = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return addDays(local, 7 - weekday(local));
}

function CreateScheduleDialog({
  api,
  sites,
  defaultSite,
  onClose,
}: {
  api: WfmApi;
  sites: Site[];
  defaultSite?: string;
  onClose(created: Schedule | null): void;
}) {
  const { t } = useTranslation('wfm');
  const start = nextMonday();
  const [siteId, setSiteId] = useState(defaultSite ?? sites[0]?.id ?? '');
  const [name, setName] = useState('');
  const [periodStart, setPeriodStart] = useState(start);
  const [periodEnd, setPeriodEnd] = useState(addDays(start, SCHEDULE_MAX_DAYS - 1));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ key: WfmErrorKey; field?: string }>();
  const on = (field: string) => (error?.field === field ? t(`errors.${error.key}`) : undefined);
  const save = () => {
    setError(undefined);
    if (periodEnd < periodStart) return setError({ key: 'periodBackwards', field: 'periodEnd' });
    setSaving(true);
    api.createSchedule({ siteId, name, periodStart, periodEnd }).then(
      (created) => {
        toastQueue.add(
          { title: t('schedules.created', { name: created.name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(created);
      },
      (failure: unknown) => {
        setSaving(false);
        setError(wfmErrorKey(failure));
      },
    );
  };
  const banner =
    error && !['siteId', 'name', 'periodStart', 'periodEnd'].includes(error.field ?? '')
      ? t(`errors.${error.key}`)
      : undefined;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose(null))}
      title={t('schedules.createTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving || !name.trim() || !siteId} onPress={save}>
            {t('schedules.createSubmit')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <Select
          label={t('schedules.site')}
          options={sites.map((site) => ({ id: site.id, label: site.name }))}
          selectedKey={siteId}
          isInvalid={!!on('siteId')}
          errorMessage={on('siteId')}
          onSelectionChange={(key) => setSiteId(String(key))}
        />
        <TextField
          label={t('schedules.name')}
          value={name}
          maxLength={80}
          isRequired
          isInvalid={!!on('name')}
          errorMessage={on('name')}
          onChange={setName}
        />
        <div className="wfm-form-grid">
          <TextField
            label={t('schedules.start')}
            type="date"
            value={periodStart}
            isInvalid={!!on('periodStart')}
            errorMessage={on('periodStart')}
            onChange={setPeriodStart}
          />
          <TextField
            label={t('schedules.end')}
            type="date"
            value={periodEnd}
            description={t('schedules.periodHint', { days: SCHEDULE_MAX_DAYS })}
            isInvalid={!!on('periodEnd')}
            errorMessage={on('periodEnd')}
            onChange={setPeriodEnd}
          />
        </div>
        {banner ? (
          <p role="alert" className="wfm-error">
            {banner}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── the grid ─────────────────────────────

function ScheduleEditor({
  api,
  scheduleId,
  sites,
  onBack,
  onSignIn,
}: {
  api: WfmApi;
  scheduleId: string;
  sites: Site[];
  onBack(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const heading = useRef<HTMLHeadingElement>(null);
  const [detail, setDetail] = useState<ScheduleDetail | null>(null);
  const [loadError, setLoadError] = useState<unknown>();
  const [round, setRound] = useState(0);
  const [agents, setAgents] = useState<AssignableAgent[]>([]);
  const [templates, setTemplates] = useState<ShiftTemplate[]>([]);
  const [brush, setBrush] = useState<string>(CLEAR);
  const [pending, setPending] = useState<PendingChanges>(new Map());
  const [busy, setBusy] = useState<'saving' | 'publishing' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [filter, setFilter] = useState('');
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [focus, setFocus] = useState<{ row: number; col: number }>({ row: 0, col: 0 });
  const gridRef = useRef<HTMLTableElement>(null);
  // #1222 staffing rows: absent (null) when forecasts are switched off or the caller may not read them
  const [staffing, setStaffing] = useState<ScheduleStaffing | 'failed' | null>(null);
  const [staffingDay, setStaffingDay] = useState<ScheduleStaffingDay | null>(null);
  const [staffingAttempt, setStaffingAttempt] = useState(0);
  const savedVersion = detail?.version;
  useEffect(() => {
    if (savedVersion === undefined) return;
    let active = true;
    api.scheduleStaffing(scheduleId).then(
      (value) => {
        if (active) setStaffing(value);
      },
      (error: unknown) => {
        if (active) setStaffing(staffingHidden(error) ? null : 'failed');
      },
    );
    return () => {
      active = false;
    };
  }, [api, scheduleId, savedVersion, staffingAttempt]);

  useEffect(() => {
    let active = true;
    setLoadError(undefined);
    Promise.all([api.schedule(scheduleId), api.agents()]).then(
      async ([schedule, people]) => {
        const shapes = await api.shiftTemplates(schedule.siteId);
        if (!active) return;
        setDetail(schedule);
        setAgents(people.items);
        setTemplates(shapes.items);
        setBrush((current) =>
          current === CLEAR ? (shapes.items.find((item) => item.isActive)?.id ?? CLEAR) : current,
        );
      },
      (failure: unknown) => {
        if (active) setLoadError(failure);
      },
    );
    return () => {
      active = false;
    };
  }, [api, scheduleId, round]);

  useEffect(() => {
    requestAnimationFrame(() => heading.current?.focus());
  }, []);

  const saved = useMemo(() => assignmentGrid(detail?.assignments ?? []), [detail]);
  const problems = useMemo(
    () => (detail ? violationsByCell(detail) : new Map<string, Violation[]>()),
    [detail],
  );
  const days = useMemo(
    () => (detail ? periodDays(detail.periodStart, detail.periodEnd) : []),
    [detail],
  );
  const templateById = useMemo(
    () => new Map(templates.map((item) => [item.id, item])),
    [templates],
  );
  const agentName = (userId: string) =>
    agents.find((agent) => agent.userId === userId)?.displayName ?? t('schedules.unknownAgent');
  // agents who are no longer assignable still show while they hold a shift in this schedule
  const rows = useMemo(() => {
    const known = new Set(agents.map((agent) => agent.userId));
    const orphans = [...new Set((detail?.assignments ?? []).map((item) => item.userId))]
      .filter((userId) => !known.has(userId))
      .map((userId) => ({ userId, displayName: t('schedules.unknownAgent'), teamId: null }));
    const flagged = new Set((detail?.violations ?? []).map((item) => item.userId));
    const all = [...agents, ...orphans].filter(
      (agent) => !onlyProblems || flagged.has(agent.userId),
    );
    const query = filter.trim().toLocaleLowerCase(locale);
    return query
      ? all.filter((agent) => agent.displayName.toLocaleLowerCase(locale).includes(query))
      : all;
  }, [agents, detail, filter, onlyProblems, locale, t]);
  // edits not yet saved would be lost by closing the tab
  const unsaved = pending.size > 0;
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  if (loadError && !detail)
    return (
      <main className="wfm-root">
        <Button variant="ghost" onPress={onBack}>
          {t('schedules.back')}
        </Button>
        <LoadAlert
          error={loadError}
          onRetry={() => setRound((value) => value + 1)}
          onSignIn={onSignIn}
        />
      </main>
    );
  if (!detail)
    return (
      <main className="wfm-root" aria-busy="true">
        <Button variant="ghost" onPress={onBack}>
          {t('schedules.back')}
        </Button>
        <ListSkeleton label={t('loading')} rows={6} />
      </main>
    );

  const siteName = sites.find((site) => site.id === detail.siteId)?.name ?? '—';
  const cellTemplate = (userId: string, date: string): string | null => {
    const key = cellKey(userId, date);
    if (pending.has(key)) return pending.get(key) ?? null;
    return saved.get(key)?.templateId ?? null;
  };
  const cellCode = (userId: string, date: string): string | null => {
    const key = cellKey(userId, date);
    if (pending.has(key)) {
      const id = pending.get(key);
      return id ? (templateById.get(id)?.code ?? '?') : null;
    }
    return saved.get(key)?.templateCode ?? null;
  };
  const paint = (userId: string, date: string) => {
    if (busy) return;
    const templateId = brush === CLEAR ? null : brush;
    if (cellTemplate(userId, date) === templateId) return;
    setPending((current) => withChange(current, saved, cellKey(userId, date), templateId));
  };
  const clearCell = (userId: string, date: string) =>
    setPending((current) => withChange(current, saved, cellKey(userId, date), null));

  const saveChanges = async () => {
    const changes = pendingList(pending);
    if (!changes.length) return;
    setBusy('saving');
    let sent = 0;
    try {
      let latest = detail;
      for (let index = 0; index < changes.length; index += ASSIGNMENT_BATCH_MAX) {
        const batch = changes.slice(index, index + ASSIGNMENT_BATCH_MAX);
        latest = await api.setAssignments(detail.id, batch);
        sent += batch.length;
      }
      setDetail(latest);
      setPending(new Map());
      toastQueue.add(
        {
          title: latest.violations.length
            ? t('schedules.savedWithProblems', { count: latest.violations.length })
            : t('schedules.saved'),
          tone: latest.violations.length ? 'attention' : 'success',
        },
        { timeout: TOAST_MS },
      );
    } catch (failure) {
      const { key } = wfmErrorKey(failure);
      toastQueue.add({ title: t(`errors.${key}`), tone: 'critical' }, { timeout: TOAST_MS });
      // what was saved before the failure is on the server: read it again, keep only the edits not yet sent
      const saved = new Set(
        changes.slice(0, sent).map((item) => cellKey(item.userId, item.dateLocal)),
      );
      setPending((current) => new Map([...current].filter(([key]) => !saved.has(key))));
      setRound((value) => value + 1);
    } finally {
      setBusy(null);
    }
  };

  const publish = async () => {
    setBusy('publishing');
    try {
      const published = await api.publish(detail.id, detail.version);
      setDetail(published);
      setConfirming(false);
      toastQueue.add(
        { title: t('schedules.publishedToast', { name: published.name }), tone: 'success' },
        { timeout: TOAST_MS },
      );
    } catch (failure) {
      setConfirming(false);
      if (failure instanceof WfmApiError && failure.violations.length)
        setDetail({ ...detail, violations: failure.violations });
      const { key } = wfmErrorKey(failure);
      toastQueue.add({ title: t(`errors.${key}`), tone: 'critical' }, { timeout: TOAST_MS });
      if (key === 'changed') setRound((value) => value + 1);
    } finally {
      setBusy(null);
    }
  };

  const focusCell = (row: number, col: number) => {
    const next = {
      row: Math.max(0, Math.min(rows.length - 1, row)),
      col: Math.max(0, Math.min(days.length - 1, col)),
    };
    setFocus(next);
    requestAnimationFrame(() =>
      gridRef.current?.querySelector<HTMLElement>(`[data-cell="${next.row}:${next.col}"]`)?.focus(),
    );
  };
  const onCellKey = (event: KeyboardEvent, row: number, col: number) => {
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
    };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      focusCell(row + move[0], col + move[1]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusCell(row, 0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusCell(row, days.length - 1);
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      clearCell(rows[row]!.userId, days[col]!);
    }
  };

  const dayLabel = (date: string) => ({
    weekday: new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      weekday: 'short',
      timeZone: 'UTC',
    }),
    day: new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    }),
  });
  const violationText = (violation: Violation) => {
    const values = { limit: violation.limit ?? '', actual: violation.actual ?? '' };
    if (violation.code !== 'BREAK_REQUIRED') return t(`violation.${violation.code}`, values);
    // hours worked without a break are over the limit; a break that is too short is under it (minutes)
    return (violation.actual ?? 0) > (violation.limit ?? 0)
      ? t('violation.BREAK_REQUIRED_STRETCH', values)
      : t('violation.BREAK_REQUIRED_SHORT', values);
  };
  const pendingCount = pending.size;
  // a filter can drop the focused row: the grid keeps exactly one tab stop
  const focusRow = Math.max(0, Math.min(focus.row, rows.length - 1));
  const canPublish = !busy && pendingCount === 0 && detail.violations.length === 0;
  const publishHint =
    pendingCount > 0
      ? t('schedules.publishBlockedPending')
      : detail.violations.length
        ? t('schedules.publishBlockedProblems', { count: detail.violations.length })
        : detail.status === 'PUBLISHED' && !detail.hasUnpublishedChanges
          ? t('schedules.publishUpToDate')
          : t('schedules.publishReady');
  const brushOptions = [
    ...templates
      .filter((item) => item.isActive)
      .map((item) => ({
        id: item.id,
        label: t('schedules.brushTemplate', {
          code: item.code,
          window: shiftWindow(item.startLocal, item.durationMin),
        }),
      })),
    { id: CLEAR, label: t('schedules.brushClear') },
  ];
  const rowAgents = new Set((detail.assignments ?? []).map((item) => item.userId)).size;
  const brushLabel =
    brush === CLEAR ? t('schedules.brushClear') : (templateById.get(brush)?.code ?? '');

  const cellStart = (userId: string, date: string): string | null => {
    const key = cellKey(userId, date);
    if (pending.has(key)) {
      const id = pending.get(key);
      return id ? (templateById.get(id)?.startLocal ?? null) : null;
    }
    return saved.get(key)?.startLocal ?? null;
  };

  return (
    <main className="wfm-root wfm-editor">
      <Button variant="ghost" onPress={() => (pendingCount > 0 ? setLeaving(true) : onBack())}>
        {t('schedules.back')}
      </Button>
      <header className="wfm-editor-head">
        <div className="wfm-head">
          <h1 ref={heading} tabIndex={-1}>
            {detail.name}
          </h1>
          <p className="wfm-muted">
            {t('schedules.meta', {
              site: siteName,
              timezone: detail.timezone,
              from: dayLabel(detail.periodStart).day,
              to: dayLabel(detail.periodEnd).day,
            })}
          </p>
          <div className="wfm-chips">
            <StatusBadge schedule={detail} />
            <span className="wfm-muted">
              {t('schedules.versionLine', {
                version: detail.version,
                published: detail.publishedVersion ?? '—',
              })}
            </span>
          </div>
        </div>
        <div className="wfm-editor-actions">
          <p className="wfm-muted" id="wfm-publish-hint">
            {publishHint}
          </p>
          <div className="wfm-chips">
            {pendingCount > 0 ? (
              <>
                <Button
                  variant="secondary"
                  isDisabled={!!busy}
                  onPress={() => setPending(new Map())}
                >
                  {t('schedules.discard')}
                </Button>
                <Button variant="primary" isDisabled={!!busy} onPress={() => void saveChanges()}>
                  {t('schedules.saveChanges', { count: pendingCount })}
                </Button>
              </>
            ) : null}
            <Button
              variant={pendingCount > 0 ? 'secondary' : 'primary'}
              isDisabled={!canPublish}
              aria-describedby="wfm-publish-hint"
              onPress={() => setConfirming(true)}
            >
              {t('schedules.publish')}
            </Button>
          </div>
        </div>
      </header>

      <div className="wfm-toolbar">
        <Select
          className="wfm-filter-select"
          label={t('schedules.brush')}
          description={t('schedules.brushHint')}
          options={brushOptions}
          selectedKey={brush}
          onSelectionChange={(key) => setBrush(String(key))}
        />
        <SearchField
          className="wfm-filter-select"
          label={t('schedules.filterAgents')}
          value={filter}
          onChange={setFilter}
        />
        <Switch isSelected={onlyProblems} onChange={setOnlyProblems}>
          {t('schedules.onlyProblems')}
        </Switch>
      </div>
      {templates.filter((item) => item.isActive).length === 0 ? (
        <p className="wfm-empty">{t('schedules.noTemplates')}</p>
      ) : null}
      {loadError ? (
        <LoadAlert
          error={loadError}
          onRetry={() => setRound((value) => value + 1)}
          onSignIn={onSignIn}
        />
      ) : null}

      <div className="wfm-editor-body">
        <div className="wfm-grid-scroll" tabIndex={-1}>
          {rows.length === 0 ? (
            <p className="wfm-empty">
              {filter || onlyProblems ? t('schedules.noAgentMatch') : t('schedules.noAgents')}
            </p>
          ) : (
            <table
              ref={gridRef}
              className="wfm-grid"
              role="grid"
              aria-label={t('schedules.gridLabel', { brush: brushLabel })}
              aria-rowcount={
                rows.length + 1 + (staffing === 'failed' ? 1 : staffing ? STAFFING_ROWS : 0)
              }
              aria-colcount={days.length + 1}
              aria-busy={busy === 'saving' || undefined}
            >
              <thead>
                <tr>
                  <th scope="col" className="wfm-grid-agent">
                    {t('schedules.agent')}
                  </th>
                  {days.map((date) => {
                    const label = dayLabel(date);
                    return (
                      <th
                        key={date}
                        scope="col"
                        data-weekend={weekday(date) >= 5 || undefined}
                        data-week-start={weekday(date) === 0 || undefined}
                      >
                        <span className="wfm-grid-weekday">{label.weekday}</span>
                        <span>{label.day}</span>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.map((agent, row) => (
                  <tr key={agent.userId}>
                    <th scope="row" className="wfm-grid-agent">
                      <span className="wfm-wrap">{agent.displayName}</span>
                    </th>
                    {days.map((date, col) => {
                      const key = cellKey(agent.userId, date);
                      const code = cellCode(agent.userId, date);
                      const list = pending.has(key) ? [] : (problems.get(key) ?? []);
                      const isPending = pending.has(key);
                      const start = cellStart(agent.userId, date);
                      const off = timeOffOn(detail.timeOff ?? [], agent.userId, date);
                      const description = [
                        agent.displayName,
                        dayLabel(date).day,
                        code ?? t('schedules.cellEmpty'),
                        ...(isPending ? [t('schedules.cellPending')] : []),
                        ...(off
                          ? [
                              off.startLocal && off.endLocal
                                ? t('schedules.cellTimeOffPart', {
                                    from: off.startLocal,
                                    to: off.endLocal,
                                  })
                                : t('schedules.cellTimeOff'),
                            ]
                          : []),
                        ...list.map(violationText),
                      ].join(', ');
                      return (
                        <td
                          key={date}
                          role="gridcell"
                          data-weekend={weekday(date) >= 5 || undefined}
                          data-week-start={weekday(date) === 0 || undefined}
                        >
                          <button
                            type="button"
                            className="wfm-cell"
                            data-cell={`${row}:${col}`}
                            data-pending={isPending || undefined}
                            data-band={start ? shiftBand(start) : undefined}
                            data-time-off={off ? true : undefined}
                            data-problem={list.length > 0 || undefined}
                            tabIndex={focusRow === row && focus.col === col ? 0 : -1}
                            aria-label={description}
                            title={list.map(violationText).join('\n') || undefined}
                            onFocus={() => setFocus({ row, col })}
                            onKeyDown={(event) => onCellKey(event, row, col)}
                            onClick={() => paint(agent.userId, date)}
                          >
                            {code ?? ''}
                            {off ? (
                              // text, not only the stripes: a shift left on approved time off must be seen
                              <span className="wfm-cell-off" aria-hidden="true">
                                {off.startLocal
                                  ? t('schedules.offMarkPart')
                                  : t('schedules.offMark')}
                              </span>
                            ) : null}
                            {list.length > 0 ? (
                              <span className="wfm-cell-flag" aria-hidden="true">
                                !
                              </span>
                            ) : null}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
              {staffing === 'failed' ? (
                <tfoot>
                  <tr>
                    <th scope="row" className="wfm-grid-agent">
                      {t('schedules.staffing.title')}
                    </th>
                    <td colSpan={days.length}>
                      <span role="alert">{t('schedules.staffing.loadFailed')}</span>{' '}
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() => setStaffingAttempt((value) => value + 1)}
                      >
                        {t('retry')}
                      </Button>
                    </td>
                  </tr>
                </tfoot>
              ) : staffing ? (
                <StaffingRows staffing={staffing} days={days} unsaved={pending.size > 0} />
              ) : null}
            </table>
          )}
        </div>

        <aside className="wfm-side" aria-labelledby="wfm-problems-title">
          <h2 id="wfm-problems-title">
            {t('schedules.problemsTitle', { count: detail.violations.length })}
          </h2>
          {detail.violations.length === 0 ? (
            <p className="wfm-muted">
              {pendingCount > 0 ? t('schedules.problemsAfterSave') : t('schedules.noProblems')}
            </p>
          ) : (
            <ul className="wfm-problems">
              {detail.violations.map((violation, index) => {
                const row = rows.findIndex((agent) => agent.userId === violation.userId);
                const col = days.indexOf(violation.dateLocal);
                return (
                  <li key={`${violation.code}-${violation.userId}-${violation.dateLocal}-${index}`}>
                    <strong className="wfm-wrap">{agentName(violation.userId)}</strong>
                    <span>{dayLabel(violation.dateLocal).day}</span>
                    <span>{violationText(violation)}</span>
                    {row >= 0 && col >= 0 ? (
                      <Button size="sm" variant="ghost" onPress={() => focusCell(row, col)}>
                        {t('schedules.showCell')}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {staffing && staffing !== 'failed' ? (
            <div className="wfm-section">
              <h2>{t('schedules.staffing.sourceTitle')}</h2>
              <p className="wfm-muted">
                {staffing.forecasts.length
                  ? t('schedules.staffing.from', {
                      names: staffing.forecasts.map((item) => item.name).join(', '),
                    })
                  : t('schedules.staffing.noForecast')}
              </p>
              {staffing.forecasts.length && staffing.groupsWithoutForecast.length ? (
                <p className="wfm-muted">
                  {t('schedules.staffing.missing', {
                    names: staffing.groupsWithoutForecast.map((item) => item.name).join(', '),
                  })}
                </p>
              ) : null}
              {pending.size > 0 && staffing.forecasts.length ? (
                <p className="wfm-muted">{t('schedules.staffing.savedOnly')}</p>
              ) : null}
              {staffing.forecasts.length ? (
                shortDays(staffing).length ? (
                  <>
                    <h3 className="wfm-subhead">{t('schedules.staffing.shortDaysTitle')}</h3>
                    <ul className="wfm-short-days">
                      {shortDays(staffing).map((day) => {
                        const tone = coverageTone(day);
                        return (
                          <li key={day.dateLocal}>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={t('schedules.staffing.openDay', {
                                date: staffingDayName(locale)(day.dateLocal),
                                short: day.shortIntervals,
                                of: day.requiredIntervals,
                              })}
                              onPress={() => setStaffingDay(day)}
                            >
                              {t('schedules.staffing.dayLink', {
                                date: staffingDayName(locale)(day.dateLocal),
                                short: day.shortIntervals,
                                of: day.requiredIntervals,
                              })}
                            </Button>
                            <Badge tone={tone === 'critical' ? 'critical' : 'attention'}>
                              {t(
                                tone === 'critical'
                                  ? 'schedules.staffing.tone.critical'
                                  : 'schedules.staffing.tone.short',
                              )}
                            </Badge>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                ) : (
                  <p className="wfm-muted">{t('schedules.staffing.noShortDays')}</p>
                )
              ) : null}
            </div>
          ) : null}
          <h2>{t('schedules.legendTitle')}</h2>
          <ul className="wfm-legend">
            {templates.map((item) => (
              <li key={item.id}>
                <span className="wfm-code wfm-chip" data-band={shiftBand(item.startLocal)}>
                  {item.code}
                </span>
                <span>
                  {t('schedules.legendItem', {
                    name: item.name,
                    window: shiftWindow(item.startLocal, item.durationMin),
                    hours: hoursText(item.durationMin),
                  })}
                  {item.isActive ? '' : ` · ${t('setup.inactive')}`}
                </span>
              </li>
            ))}
          </ul>
        </aside>
      </div>

      {staffingDay ? (
        <StaffingDayDialog day={staffingDay} onClose={() => setStaffingDay(null)} />
      ) : null}
      <Dialog
        isOpen={leaving}
        role="alertdialog"
        describedBy="wfm-leave-what"
        onOpenChange={setLeaving}
        title={t('schedules.leaveTitle')}
        footer={(close) => (
          <>
            <Button variant="secondary" onPress={close}>
              {t('schedules.leaveStay')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                setLeaving(false);
                onBack();
              }}
            >
              {t('schedules.leaveDiscard', { count: pendingCount })}
            </Button>
          </>
        )}
      >
        <p id="wfm-leave-what">{t('schedules.leaveBody', { count: pendingCount })}</p>
      </Dialog>
      <Dialog
        isOpen={confirming}
        role="alertdialog"
        describedBy="wfm-publish-what"
        onOpenChange={setConfirming}
        title={t('schedules.confirmTitle', { name: detail.name })}
        footer={(close) => (
          <>
            <Button variant="secondary" onPress={close}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              isDisabled={busy === 'publishing'}
              onPress={() => void publish()}
            >
              {t('schedules.publishNow')}
            </Button>
          </>
        )}
      >
        <p id="wfm-publish-what">
          {t('schedules.confirmBody', {
            agents: rowAgents,
            shifts: detail.assignments.length,
            version: detail.version,
          })}
        </p>
      </Dialog>
    </main>
  );
}

// ───────────────────────────── #1222 staffing rows ─────────────────────────────

const STAFFING_ROWS = 3;

/**
 * Three rows under the grid from the forecasts in use: how much of the required staffing the saved schedule covers,
 * how many 15-minute intervals are short, and the voice service level those people would give. Numbers are per day;
 * the short count opens the day's intervals.
 */
/** short days first by how badly; the grid shows the numbers, this list opens a day */
function shortDays(staffing: ScheduleStaffing): ScheduleStaffingDay[] {
  return staffing.days.filter((day) => {
    const tone = coverageTone(day);
    return tone === 'short' || tone === 'critical';
  });
}

function StaffingRows({
  staffing,
  days,
  unsaved,
}: {
  staffing: ScheduleStaffing;
  days: string[];
  unsaved: boolean;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const byDate = new Map(staffing.days.map((day) => [day.dateLocal, day]));
  if (staffing.forecasts.length === 0)
    return (
      <tfoot>
        <tr>
          <th scope="row" className="wfm-grid-agent">
            {t('schedules.staffing.title')}
          </th>
          <td colSpan={days.length} className="wfm-muted">
            {t('schedules.staffing.noForecast')}
          </td>
        </tr>
      </tfoot>
    );
  const cells = (render: (day: ScheduleStaffingDay | undefined) => ReactNode) =>
    days.map((date) => (
      <td key={date} data-weekend={weekday(date) >= 5 || undefined}>
        {render(byDate.get(date))}
      </td>
    ));
  return (
    <tfoot>
      <tr>
        <th scope="row" className="wfm-grid-agent">
          {t('schedules.staffing.coverage')}
          {unsaved ? (
            <>
              <span aria-hidden="true" className="wfm-muted">
                {' '}
                *
              </span>
              <span className="wfm-visually-hidden"> ({t('schedules.staffing.savedOnly')})</span>
            </>
          ) : null}
        </th>
        {cells((day) =>
          day?.coveragePct === null || day?.coveragePct === undefined
            ? '—'
            : `${number.format(day.coveragePct)}%`,
        )}
      </tr>
      <tr>
        <th scope="row" className="wfm-grid-agent">
          {t('schedules.staffing.short')}
        </th>
        {days.map((date) => {
          const day = byDate.get(date);
          const tone = day ? coverageTone(day) : 'none';
          return (
            <td key={date} data-tone={tone} data-weekend={weekday(date) >= 5 || undefined}>
              {day && tone !== 'none' ? (
                <>
                  {tone === 'critical' ? <span aria-hidden="true">! </span> : null}
                  {t('schedules.staffing.shortOf', {
                    short: day.shortIntervals,
                    of: day.requiredIntervals,
                  })}
                  {tone === 'ok' ? null : (
                    <span className="wfm-visually-hidden">
                      {' '}
                      ({t(`schedules.staffing.tone.${tone === 'critical' ? 'critical' : 'short'}`)})
                    </span>
                  )}
                </>
              ) : (
                '—'
              )}
            </td>
          );
        })}
      </tr>
      <tr>
        <th scope="row" className="wfm-grid-agent">
          {t('schedules.staffing.sl')}
        </th>
        {cells((day) =>
          day?.projectedSlPct === null || day?.projectedSlPct === undefined
            ? '—'
            : `${number.format(day.projectedSlPct)}%`,
        )}
      </tr>
    </tfoot>
  );
}

function StaffingDayDialog({ day, onClose }: { day: ScheduleStaffingDay; onClose(): void }) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const rows = day.intervals.filter((slot) => slot.required > 0);
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t('schedules.staffing.dayTitle', { date: staffingDayName(locale)(day.dateLocal) })}
      footer={(close) => <Button onPress={close}>{t('schedules.staffing.close')}</Button>}
    >
      <p className="wfm-muted">{t('schedules.staffing.dayHint')}</p>
      <div
        className="wfm-interval-scroll"
        role="region"
        tabIndex={0}
        aria-label={t('schedules.staffing.dayTitle', {
          date: staffingDayName(locale)(day.dateLocal),
        })}
      >
        <table className="wfm-interval-table">
          <thead>
            <tr>
              <th scope="col">{t('forecasts.volume.time')}</th>
              <th scope="col" className="wfm-num-col">
                {t('schedules.staffing.required')}
              </th>
              <th scope="col" className="wfm-num-col">
                {t('schedules.staffing.planned')}
              </th>
              <th scope="col" className="wfm-num-col">
                {t('schedules.staffing.net')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((slot) => {
              const net = slot.planned - slot.required;
              return (
                <tr key={slot.intervalStart}>
                  <th scope="row" className="wfm-num">
                    {minuteLabel(slot.minuteLocal)}
                  </th>
                  <td className="wfm-num">{slot.required}</td>
                  <td className="wfm-num">{slot.planned}</td>
                  <td className="wfm-num" data-low={net < 0 || undefined}>
                    {net > 0 ? `+${net}` : net < 0 ? `−${-net}` : '0'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Dialog>
  );
}

function staffingDayName(locale: string) {
  const format = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  return (date: string) => format.format(new Date(`${date}T00:00:00Z`));
}
