/**
 * #1222 "Forecasts" for a planner or an Admin (plan §5.1, mockup `forecasts` and `forecast`): the list of forecasts,
 * history files, special days and target profiles, and a forecast in four steps — setup, volume and handle time per
 * 15 minutes, the people it needs, and putting it to use. Every number is checked again by the API; this page shows
 * what it answers. A forecast in use feeds the staffing rows of the schedules of its group's site.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Checkbox,
  Column,
  Dialog,
  FileTrigger,
  Row,
  Select,
  Tab,
  Table,
  TableBody,
  TableHeader,
  TabList,
  TabPanel,
  Tabs,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import {
  FORECAST_CHANNELS,
  MODEL_HISTORY_WEEKS,
  ahtOf,
  ahtText,
  dayIntervals,
  daySl,
  dayStaffing,
  forecastDates,
  forecastEditable,
  forecastTone,
  minuteLabel,
  bulkSelection,
  minuteOf,
  nextMonday,
  staffingSummary,
  volumeOf,
  volumeTotal,
  wfmErrorKey,
  type BulkEditInput,
  type Forecast,
  type ForecastChannel,
  type ForecastDetail,
  type ForecastProfile,
  type HistoryImport,
  type IntervalEdit,
  type PlanningGroup,
  type SpecialDay,
  type StaffingTargets,
  type WfmApi,
} from '@d-contact/agent-pages/wfm/model';
import { ListFrame, ListSkeleton, LoadAlert, useLoad } from '@d-contact/agent-pages/wfm';
import '@d-contact/agent-pages/wfm.css';

interface Props {
  api: WfmApi;
  onSignIn?: () => void;
}

type ForecastTab = 'list' | 'history' | 'special' | 'profiles';
type Step = 1 | 2 | 3 | 4;
const TOAST_MS = 5000;
const ALL = '__all__';
const GROUP_DEFAULT = '__group__';
const done = (title: string) => toastQueue.add({ title, tone: 'success' }, { timeout: TOAST_MS });

export function WfmForecastsPage({ api, onSignIn }: Props) {
  const { t } = useTranslation('wfm');
  const ready = useShellTokens();
  const [tab, setTab] = useState<ForecastTab>('list');
  const [open, setOpen] = useState<{ id: string | null } | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const returning = useRef(false);
  useEffect(() => {
    if (open || !returning.current) return;
    returning.current = false;
    requestAnimationFrame(() => listHeading.current?.focus());
  }, [open]);
  const [groups, reloadGroups] = useLoad(() => api.planningGroups(), 'groups');
  const [forecasts, reloadForecasts] = useLoad(() => api.forecasts(), 'forecasts');
  if (!ready) return null;
  const groupList = groups.data?.items ?? [];
  if (open)
    return (
      <ForecastWizard
        key={open.id ?? 'new'}
        api={api}
        forecastId={open.id}
        groups={groupList}
        onSignIn={onSignIn}
        onCreated={(id) => setOpen({ id })}
        onClose={() => {
          returning.current = true;
          setOpen(null);
          reloadForecasts();
        }}
      />
    );
  const activeGroups = groupList.filter((group) => group.isActive && group.queueIds.length > 0);
  return (
    <main className="wfm-root">
      <header className="wfm-editor-head">
        <div className="wfm-head">
          <h1 ref={listHeading} tabIndex={-1}>
            {t('forecasts.title')}
          </h1>
          <p className="wfm-muted">{t('forecasts.scope')}</p>
        </div>
        <Button
          variant="primary"
          isDisabled={activeGroups.length === 0}
          onPress={() => setOpen({ id: null })}
        >
          {t('forecasts.create')}
        </Button>
      </header>
      {groups.status === 'failed' ? (
        <LoadAlert error={groups.error} onRetry={reloadGroups} onSignIn={onSignIn} />
      ) : null}
      {groups.status === 'ready' && activeGroups.length === 0 ? (
        <p className="wfm-empty">{t('forecasts.noGroups')}</p>
      ) : null}
      <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key as ForecastTab)}>
        <TabList aria-label={t('forecasts.tabs')}>
          <Tab id="list">{t('forecasts.list.tab')}</Tab>
          <Tab id="history">{t('forecasts.history.tab')}</Tab>
          <Tab id="special">{t('forecasts.special.tab')}</Tab>
          <Tab id="profiles">{t('forecasts.profiles.tab')}</Tab>
        </TabList>
        <TabPanel id="list" className="wfm-panel">
          <ListFrame
            state={forecasts}
            label={t('forecasts.list.label')}
            empty={t('forecasts.list.empty')}
            onRetry={reloadForecasts}
            onSignIn={onSignIn}
          >
            {(items) => (
              <>
                <ForecastTable items={items} groups={groupList} onOpen={(id) => setOpen({ id })} />
                <p className="wfm-muted">{t('forecasts.list.count', { count: items.length })}</p>
              </>
            )}
          </ListFrame>
        </TabPanel>
        <TabPanel id="history" className="wfm-panel">
          <HistoryTab api={api} groups={activeGroups} onSignIn={onSignIn} />
        </TabPanel>
        <TabPanel id="special" className="wfm-panel">
          <SpecialDaysTab api={api} groups={groupList} onSignIn={onSignIn} />
        </TabPanel>
        <TabPanel id="profiles" className="wfm-panel">
          <ProfilesTab api={api} onSignIn={onSignIn} />
        </TabPanel>
      </Tabs>
    </main>
  );
}

// ───────────────────────────── shared pieces ─────────────────────────────

function useFormat() {
  const { locale } = useLocale();
  return useMemo(() => {
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const whole = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    const day = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
    const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
    const dated = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    const stamp = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
    return {
      number: (value: number) => number.format(value),
      whole: (value: number) => whole.format(value),
      day: (dateLocal: string) => day.format(new Date(`${dateLocal}T00:00:00Z`)),
      date: (dateLocal: string) => date.format(new Date(`${dateLocal}T00:00:00Z`)),
      dated: (dateLocal: string) => dated.format(new Date(`${dateLocal}T00:00:00Z`)),
      stamp: (iso: string) => stamp.format(new Date(iso)),
    };
  }, [locale]);
}

function StatusBadge({ status }: { status: Forecast['status'] }) {
  const { t } = useTranslation('wfm');
  return <Badge tone={forecastTone(status)}>{t(`forecasts.status.${status}`)}</Badge>;
}

const groupName = (groups: readonly PlanningGroup[], id: string | null) =>
  groups.find((group) => group.id === id)?.name ?? '—';

function ForecastTable({
  items,
  groups,
  onOpen,
}: {
  items: Forecast[];
  groups: PlanningGroup[];
  onOpen(id: string): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  return (
    <Table aria-label={t('forecasts.list.label')}>
      <TableHeader>
        <Column isRowHeader>{t('forecasts.list.name')}</Column>
        <Column>{t('forecasts.list.status')}</Column>
        <Column>{t('forecasts.list.period')}</Column>
        <Column>{t('forecasts.list.group')}</Column>
        <Column>{t('forecasts.list.channels')}</Column>
        <Column>{t('forecasts.list.lastRun')}</Column>
        <Column>{t('setup.action')}</Column>
      </TableHeader>
      <TableBody>
        {items.map((forecast) => (
          <Row key={forecast.id} id={forecast.id}>
            <Cell>
              <span className="wfm-wrap">{forecast.name}</span>
            </Cell>
            <Cell>
              <StatusBadge status={forecast.status} />
            </Cell>
            <Cell>
              <span className="wfm-nowrap">
                {t('forecasts.list.range', {
                  from: format.date(forecast.startDate),
                  to: format.date(forecast.endDate),
                })}
              </span>
            </Cell>
            <Cell>
              <span className="wfm-wrap">{groupName(groups, forecast.groupId)}</span>
            </Cell>
            <Cell>
              <span className="wfm-wrap">
                {forecast.channels.map((channel) => t(`forecasts.channel.${channel}`)).join(', ')}
              </span>
            </Cell>
            <Cell>{forecast.lastRunAt ? format.stamp(forecast.lastRunAt) : '—'}</Cell>
            <Cell>
              <Button
                size="sm"
                variant="secondary"
                aria-label={t('forecasts.list.openNamed', { name: forecast.name })}
                onPress={() => onOpen(forecast.id)}
              >
                {t('forecasts.list.open')}
              </Button>
            </Cell>
          </Row>
        ))}
      </TableBody>
    </Table>
  );
}

/** a whole number typed in a target field: undefined when empty, NaN when not a whole number */
function wholeOf(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

const TARGET_LIMITS: Record<keyof StaffingTargets, [number, number]> = {
  slTargetPct: [1, 100],
  slThresholdSec: [1, 3600],
  maxOccupancyPct: [50, 100],
  shrinkagePct: [0, 90],
  chatConcurrency: [1, 20],
  chatSlowdownPct: [0, 100],
  deferrableSlaHours: [1, 168],
};
const MAIN_TARGETS = ['slTargetPct', 'slThresholdSec', 'maxOccupancyPct', 'shrinkagePct'] as const;
const MORE_TARGETS = ['chatConcurrency', 'chatSlowdownPct', 'deferrableSlaHours'] as const;
type TargetKey = keyof StaffingTargets;
type TargetDraft = Partial<Record<TargetKey, string>>;

function targetDraft(values: Partial<Record<TargetKey, number | null>>): TargetDraft {
  return Object.fromEntries(
    Object.entries(values)
      .filter(([key]) => key in TARGET_LIMITS)
      .map(([key, value]) => [key, value === null || value === undefined ? '' : String(value)]),
  );
}

/** the typed targets as numbers; `invalid` names the first field out of range */
function readTargets(draft: TargetDraft): {
  values: Partial<StaffingTargets>;
  invalid?: TargetKey;
} {
  const values: Partial<StaffingTargets> = {};
  for (const key of Object.keys(TARGET_LIMITS) as TargetKey[]) {
    const value = wholeOf(draft[key] ?? '');
    if (value === undefined) continue;
    const [min, max] = TARGET_LIMITS[key];
    if (Number.isNaN(value) || value < min || value > max) return { values, invalid: key };
    values[key] = value;
  }
  return { values };
}

function TargetFields({
  draft,
  onChange,
  invalid,
  serverField,
  serverMessage,
  blankHint,
}: {
  draft: TargetDraft;
  onChange(next: TargetDraft): void;
  invalid?: TargetKey;
  serverField?: string;
  serverMessage?: string;
  /** what an empty field means, e.g. "from the profile" */
  blankHint?: string;
}) {
  const { t } = useTranslation('wfm');
  const field = (key: TargetKey) => (
    <TextField
      key={key}
      label={t(`forecasts.targets.${key}`)}
      inputMode="numeric"
      value={draft[key] ?? ''}
      onChange={(value) => onChange({ ...draft, [key]: value })}
      description={
        blankHint ??
        t('forecasts.targets.range', { min: TARGET_LIMITS[key][0], max: TARGET_LIMITS[key][1] })
      }
      errorMessage={
        invalid === key
          ? t('forecasts.targets.outOfRange', {
              min: TARGET_LIMITS[key][0],
              max: TARGET_LIMITS[key][1],
            })
          : serverField === key
            ? serverMessage
            : undefined
      }
      isInvalid={invalid === key || serverField === key}
    />
  );
  return (
    <>
      <div className="wfm-form-grid">{MAIN_TARGETS.map(field)}</div>
      <details className="wfm-more">
        <summary>{t('forecasts.targets.more')}</summary>
        <div className="wfm-form-grid">{MORE_TARGETS.map(field)}</div>
      </details>
    </>
  );
}

/**
 * One series of bars over the wall clock of a day; the table beside it carries the same numbers. The axis labels
 * are HTML at the type scale, so they keep their size however wide the plot is drawn.
 */
function IntervalBars({
  points,
  title,
  caption,
  valueText,
}: {
  points: { minuteLocal: number; value: number }[];
  title: string;
  caption: string;
  valueText(value: number): string;
}) {
  const { t } = useTranslation('wfm');
  const captionId = useId();
  const width = 960;
  const height = 160;
  const max = Math.max(1, ...points.map((point) => point.value));
  const step = niceStep(max);
  const ceiling = Math.ceil(max / step) * step;
  const x = (minute: number) => (minute / 1440) * width;
  const y = (value: number) => height - (value / ceiling) * height;
  const barWidth = width / 96 - 2;
  const ticks = Array.from({ length: Math.round(ceiling / step) + 1 }, (_, index) => index * step);
  const peak = points.reduce<{ minuteLocal: number; value: number } | undefined>(
    (best, point) => (point.value > (best?.value ?? 0) ? point : best),
    undefined,
  );
  const label = peak
    ? t('forecasts.chartPeak', {
        title,
        value: valueText(peak.value),
        time: minuteLabel(peak.minuteLocal),
      })
    : t('forecasts.chartEmpty', { title });
  return (
    <figure className="wfm-chart">
      <div className="wfm-chart-plot">
        <ul className="wfm-chart-y" aria-hidden="true">
          {ticks.map((tick) => (
            <li key={tick} style={{ insetBlockEnd: `${(tick / ceiling) * 100}%` }}>
              {valueText(tick)}
            </li>
          ))}
        </ul>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={label}
          aria-describedby={captionId}
        >
          {ticks.map((tick) => (
            <line
              key={tick}
              className="wfm-chart-grid"
              x1={0}
              x2={width}
              y1={y(tick)}
              y2={y(tick)}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {points.map((point) =>
            point.value > 0 ? (
              <rect
                key={`${point.minuteLocal}-${point.value}`}
                className="wfm-chart-bar"
                x={x(point.minuteLocal) + 1}
                y={y(point.value)}
                width={barWidth}
                height={height - y(point.value)}
              >
                <title>{`${minuteLabel(point.minuteLocal)} · ${valueText(point.value)}`}</title>
              </rect>
            ) : null,
          )}
        </svg>
      </div>
      <ol className="wfm-chart-x" aria-hidden="true">
        {[0, 180, 360, 540, 720, 900, 1080, 1260].map((minute) => (
          <li key={minute}>{minuteLabel(minute)}</li>
        ))}
      </ol>
      <figcaption id={captionId} className="wfm-muted">
        {caption}
      </figcaption>
    </figure>
  );
}

function niceStep(max: number): number {
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
}

// ───────────────────────────── history ─────────────────────────────

function HistoryTab({
  api,
  groups,
  onSignIn,
}: {
  api: WfmApi;
  groups: PlanningGroup[];
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const [groupId, setGroupId] = useState<string>();
  const selected = groupId ?? groups[0]?.id;
  const [imports, reload] = useLoad(
    () => (selected ? api.historyImports(selected) : Promise.resolve({ items: [] })),
    `imports-${selected ?? ''}`,
  );
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  async function send(file: File) {
    if (!selected) return;
    setSending(true);
    setFailure(undefined);
    try {
      const result = await api.importHistory(selected, file);
      done(
        t('forecasts.history.imported', {
          accepted: result.acceptedCount,
          skipped: result.skippedCount,
          errors: result.errorCount,
        }),
      );
    } catch (error) {
      setFailure(t(`errors.${wfmErrorKey(error).key}`));
    } finally {
      setSending(false);
      reload();
    }
  }
  if (groups.length === 0) return <p className="wfm-empty">{t('forecasts.noGroups')}</p>;
  return (
    <>
      <div className="wfm-toolbar">
        <Select
          className="wfm-filter-select"
          label={t('forecasts.group')}
          options={groups.map((group) => ({ id: group.id, label: group.name }))}
          selectedKey={selected ?? null}
          onSelectionChange={(key) => setGroupId(String(key))}
        />
        <FileTrigger
          acceptedFileTypes={['text/csv', '.csv']}
          onSelect={(files) => {
            const file = files?.[0];
            if (file) void send(file);
          }}
        >
          <Button variant="secondary" isDisabled={sending || !selected}>
            {sending ? t('forecasts.history.sending') : t('forecasts.history.upload')}
          </Button>
        </FileTrigger>
      </div>
      <p className="wfm-muted">{t('forecasts.history.hint')}</p>
      {failure ? (
        <p role="alert" className="wfm-error">
          {failure}
        </p>
      ) : null}
      <ListFrame
        state={imports}
        label={t('forecasts.history.label')}
        empty={t('forecasts.history.empty')}
        onRetry={reload}
        onSignIn={onSignIn}
      >
        {(items: HistoryImport[]) => (
          <Table aria-label={t('forecasts.history.label')}>
            <TableHeader>
              <Column isRowHeader>{t('forecasts.history.when')}</Column>
              <Column>{t('forecasts.list.status')}</Column>
              <Column>{t('forecasts.history.rows')}</Column>
              <Column>{t('forecasts.history.range')}</Column>
              <Column>{t('forecasts.history.problems')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.id} id={item.id}>
                  <Cell>{format.stamp(item.createdAt)}</Cell>
                  <Cell>
                    {item.status === 'COMPLETED' ? (
                      <Badge tone={item.errorCount > 0 ? 'attention' : 'success'}>
                        {item.errorCount > 0
                          ? t('forecasts.history.partly')
                          : t('forecasts.history.completed')}
                      </Badge>
                    ) : (
                      <Badge tone="critical">{t('forecasts.history.rejected')}</Badge>
                    )}
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">
                      {t('forecasts.history.counts', {
                        rows: format.whole(item.rowCount),
                        accepted: format.whole(item.acceptedCount),
                        skipped: format.whole(item.skippedCount),
                        errors: format.whole(item.errorCount),
                      })}
                    </span>
                  </Cell>
                  <Cell>
                    {item.firstInterval && item.lastInterval
                      ? t('forecasts.list.range', {
                          from: format.stamp(item.firstInterval),
                          to: format.stamp(item.lastInterval),
                        })
                      : '—'}
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">
                      {item.errors.length
                        ? item.errors
                            .slice(0, 3)
                            .map((row) =>
                              t('forecasts.history.problem', { line: row.line, field: row.field }),
                            )
                            .join(' · ')
                        : '—'}
                    </span>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
    </>
  );
}

// ───────────────────────────── special days ─────────────────────────────

/** a factor as the change people read: 0.65 → "−35%" */
function factorChange(factor: number, format: ReturnType<typeof useFormat>): string {
  const change = Math.round((factor - 1) * 100);
  if (change === 0) return '—';
  return `${change > 0 ? '+' : '−'}${format.whole(Math.abs(change))}%`;
}

/** a typed change in percent (−100 … +900) as a factor; undefined when empty, NaN when not a number */
function factorOf(text: string, min: number, max: number): number | undefined {
  const trimmed = text.trim().replace('−', '-');
  if (!trimmed) return undefined;
  if (!/^[+-]?\d{1,3}$/.test(trimmed)) return Number.NaN;
  const factor = 1 + Number(trimmed) / 100;
  return factor < min || factor > max ? Number.NaN : Math.round(factor * 100) / 100;
}

function SpecialDaysTab({
  api,
  groups,
  onSignIn,
}: {
  api: WfmApi;
  groups: PlanningGroup[];
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const [days, reload] = useLoad(() => api.specialDays(), 'special-days');
  const [editing, setEditing] = useState<SpecialDay | 'new' | null>(null);
  const [removing, setRemoving] = useState<SpecialDay | null>(null);
  const [removeError, setRemoveError] = useState<string>();
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('forecasts.special.hint')}</p>
        <Button variant="secondary" onPress={() => setEditing('new')}>
          {t('forecasts.special.add')}
        </Button>
      </div>
      <ListFrame
        state={days}
        label={t('forecasts.special.label')}
        empty={t('forecasts.special.empty')}
        onRetry={reload}
        onSignIn={onSignIn}
      >
        {(items: SpecialDay[]) => (
          <Table aria-label={t('forecasts.special.label')}>
            <TableHeader>
              <Column isRowHeader>{t('forecasts.special.date')}</Column>
              <Column>{t('forecasts.special.name')}</Column>
              <Column>{t('forecasts.group')}</Column>
              <Column>{t('forecasts.special.volume')}</Column>
              <Column>{t('forecasts.special.aht')}</Column>
              <Column>{t('forecasts.special.base')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((day) => (
                <Row key={day.id} id={day.id}>
                  <Cell>
                    <span className="wfm-nowrap">{format.dated(day.dateLocal)}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">{day.name}</span>
                  </Cell>
                  <Cell>
                    {day.groupId
                      ? groupName(groups, day.groupId)
                      : t('forecasts.special.allGroups')}
                  </Cell>
                  <Cell>{factorChange(day.volumeFactor, format)}</Cell>
                  <Cell>{factorChange(day.ahtFactor, format)}</Cell>
                  <Cell>
                    {day.excludeFromHistory
                      ? t('forecasts.special.excluded')
                      : t('forecasts.special.included')}
                  </Cell>
                  <Cell>
                    <div className="wfm-chips">
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t('forecasts.special.editNamed', { name: day.name })}
                        onPress={() => setEditing(day)}
                      >
                        {t('forecasts.special.edit')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('forecasts.special.removeNamed', { name: day.name })}
                        onPress={() => {
                          setRemoveError(undefined);
                          setRemoving(day);
                        }}
                      >
                        {t('forecasts.special.remove')}
                      </Button>
                    </div>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing ? (
        <SpecialDayDialog
          api={api}
          groups={groups}
          day={editing === 'new' ? null : editing}
          onClose={(saved) => {
            setEditing(null);
            if (saved) {
              done(t('forecasts.special.saved'));
              reload();
            }
          }}
        />
      ) : null}
      <Dialog
        isOpen={removing !== null}
        role="alertdialog"
        describedBy="wfm-special-remove"
        onOpenChange={(open) => (open ? undefined : setRemoving(null))}
        title={t('forecasts.special.removeTitle')}
        footer={(close) => (
          <>
            <Button variant="secondary" onPress={close}>
              {t('cancel')}
            </Button>
            <Button
              variant="danger"
              onPress={async () => {
                if (!removing) return;
                try {
                  await api.deleteSpecialDay(removing.id, removing.version);
                  setRemoving(null);
                  done(t('forecasts.special.removed'));
                } catch (error) {
                  setRemoveError(t(`errors.${wfmErrorKey(error).key}`));
                } finally {
                  reload();
                }
              }}
            >
              {t('forecasts.special.remove')}
            </Button>
          </>
        )}
      >
        <p id="wfm-special-remove">
          {removing
            ? t('forecasts.special.removeWhat', {
                name: removing.name,
                date: format.date(removing.dateLocal),
              })
            : null}
        </p>
        {removeError ? (
          <p role="alert" className="wfm-error">
            {removeError}
          </p>
        ) : null}
      </Dialog>
    </>
  );
}

function SpecialDayDialog({
  api,
  groups,
  day,
  onClose,
}: {
  api: WfmApi;
  groups: PlanningGroup[];
  day: SpecialDay | null;
  onClose(saved: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const toPct = (factor: number) => String(Math.round((factor - 1) * 100));
  const [groupId, setGroupId] = useState(day?.groupId ?? ALL);
  const [date, setDate] = useState(day?.dateLocal ?? '');
  const [name, setName] = useState(day?.name ?? '');
  const [volume, setVolume] = useState(day ? toPct(day.volumeFactor) : '0');
  const [aht, setAht] = useState(day ? toPct(day.ahtFactor) : '0');
  const [exclude, setExclude] = useState(day?.excludeFromHistory ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ key: string; field?: string }>();
  const volumeFactor = factorOf(volume, 0, 10);
  const ahtFactor = factorOf(aht, 0.1, 5);
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const valid =
    name.trim() && dateValid && !Number.isNaN(volumeFactor ?? 0) && !Number.isNaN(ahtFactor ?? 0);
  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      const values = {
        name: name.trim(),
        volumeFactor: volumeFactor ?? 1,
        ahtFactor: ahtFactor ?? 1,
        excludeFromHistory: exclude,
      };
      if (day) await api.updateSpecialDay(day.id, { ...values, expectedVersion: day.version });
      else
        await api.createSpecialDay({
          ...values,
          groupId: groupId === ALL ? null : groupId,
          dateLocal: date,
        });
      onClose(true);
    } catch (failure) {
      setError(wfmErrorKey(failure));
    } finally {
      setSaving(false);
    }
  }
  const message = error ? t(`errors.${error.key}` as 'errors.failed') : undefined;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={day ? t('forecasts.special.editTitle') : t('forecasts.special.addTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving || !valid} onPress={save}>
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <div className="wfm-form-grid">
          <TextField
            label={t('forecasts.special.date')}
            type="date"
            value={date}
            isDisabled={day !== null}
            description={day !== null ? t('forecasts.special.fixedHint') : undefined}
            onChange={setDate}
            errorMessage={error?.field === 'dateLocal' ? message : undefined}
            isInvalid={error?.field === 'dateLocal'}
          />
          <Select
            label={t('forecasts.group')}
            isDisabled={day !== null}
            description={day !== null ? t('forecasts.special.fixedHint') : undefined}
            options={[
              { id: ALL, label: t('forecasts.special.allGroups') },
              ...groups.map((group) => ({ id: group.id, label: group.name })),
            ]}
            selectedKey={groupId}
            onSelectionChange={(key) => setGroupId(String(key))}
          />
        </div>
        <TextField label={t('forecasts.special.name')} value={name} onChange={setName} />
        <div className="wfm-form-grid">
          <TextField
            label={t('forecasts.special.volumePct')}
            description={t('forecasts.special.pctHint')}
            inputMode="numeric"
            value={volume}
            onChange={setVolume}
            isInvalid={Number.isNaN(volumeFactor ?? 0)}
            errorMessage={
              Number.isNaN(volumeFactor ?? 0) ? t('forecasts.special.volumeRange') : undefined
            }
          />
          <TextField
            label={t('forecasts.special.ahtPct')}
            description={t('forecasts.special.pctHint')}
            inputMode="numeric"
            value={aht}
            onChange={setAht}
            isInvalid={Number.isNaN(ahtFactor ?? 0)}
            errorMessage={
              Number.isNaN(ahtFactor ?? 0) ? t('forecasts.special.ahtRange') : undefined
            }
          />
        </div>
        <Checkbox isSelected={exclude} onChange={setExclude}>
          {t('forecasts.special.excludeLabel')}
        </Checkbox>
        {message && error?.field !== 'dateLocal' ? (
          <p role="alert" className="wfm-error">
            {message}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── profiles ─────────────────────────────

function ProfilesTab({ api, onSignIn }: { api: WfmApi; onSignIn?: () => void }) {
  const { t } = useTranslation('wfm');
  const [profiles, reload] = useLoad(() => api.forecastProfiles(), 'profiles');
  const [editing, setEditing] = useState<ForecastProfile | 'new' | null>(null);
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('forecasts.profiles.hint')}</p>
        <Button variant="secondary" onPress={() => setEditing('new')}>
          {t('forecasts.profiles.add')}
        </Button>
      </div>
      <ListFrame
        state={profiles}
        label={t('forecasts.profiles.label')}
        empty={t('forecasts.profiles.empty')}
        onRetry={reload}
        onSignIn={onSignIn}
      >
        {(items: ForecastProfile[]) => (
          <Table aria-label={t('forecasts.profiles.label')}>
            <TableHeader>
              <Column isRowHeader>{t('forecasts.profiles.name')}</Column>
              <Column>{t('forecasts.profiles.sl')}</Column>
              <Column>{t('forecasts.targets.maxOccupancyPct')}</Column>
              <Column>{t('forecasts.targets.shrinkagePct')}</Column>
              <Column>{t('forecasts.targets.chatConcurrency')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((profile) => (
                <Row key={profile.id} id={profile.id}>
                  <Cell>
                    <span className="wfm-wrap">{profile.name}</span>
                  </Cell>
                  <Cell>
                    {t('forecasts.profiles.slValue', {
                      pct: profile.slTargetPct,
                      sec: profile.slThresholdSec,
                    })}
                  </Cell>
                  <Cell>{`${profile.maxOccupancyPct}%`}</Cell>
                  <Cell>{`${profile.shrinkagePct}%`}</Cell>
                  <Cell>{profile.chatConcurrency ?? t('forecasts.profiles.fromGroup')}</Cell>
                  <Cell>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={t('forecasts.profiles.editNamed', { name: profile.name })}
                      onPress={() => setEditing(profile)}
                    >
                      {t('forecasts.special.edit')}
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing ? (
        <ProfileDialog
          api={api}
          profile={editing === 'new' ? null : editing}
          onClose={(saved) => {
            setEditing(null);
            if (saved) {
              done(t('forecasts.profiles.saved'));
              reload();
            }
          }}
        />
      ) : null}
    </>
  );
}

function ProfileDialog({
  api,
  profile,
  onClose,
}: {
  api: WfmApi;
  profile: ForecastProfile | null;
  onClose(saved: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const [name, setName] = useState(profile?.name ?? '');
  const [draft, setDraft] = useState<TargetDraft>(
    targetDraft(
      profile ?? {
        slTargetPct: 80,
        slThresholdSec: 20,
        maxOccupancyPct: 85,
        shrinkagePct: 30,
        chatConcurrency: null,
        chatSlowdownPct: 20,
        deferrableSlaHours: 24,
      },
    ),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ key: string; field?: string }>();
  const { values, invalid } = readTargets(draft);
  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      const input = {
        ...values,
        name: name.trim(),
        chatConcurrency: values.chatConcurrency ?? null,
      };
      if (profile)
        await api.updateForecastProfile(profile.id, { ...input, expectedVersion: profile.version });
      else await api.createForecastProfile(input);
      onClose(true);
    } catch (failure) {
      setError(wfmErrorKey(failure));
    } finally {
      setSaving(false);
    }
  }
  const message = error ? t(`errors.${error.key}` as 'errors.failed') : undefined;
  return (
    <Dialog
      isOpen
      className="wfm-dialog-wide"
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={profile ? t('forecasts.profiles.editTitle') : t('forecasts.profiles.addTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            isDisabled={saving || !name.trim() || invalid !== undefined}
            onPress={save}
          >
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <TextField
          label={t('forecasts.profiles.name')}
          value={name}
          onChange={setName}
          isInvalid={error?.field === 'name'}
          errorMessage={error?.field === 'name' ? message : undefined}
        />
        <TargetFields
          draft={draft}
          onChange={setDraft}
          invalid={invalid}
          serverField={error?.field}
          serverMessage={message}
        />
        <p className="wfm-muted">{t('forecasts.profiles.chatBlank')}</p>
        {message && error?.field !== 'name' && !(error?.field && error.field in TARGET_LIMITS) ? (
          <p role="alert" className="wfm-error">
            {message}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── the forecast in four steps ─────────────────────────────

function ForecastWizard({
  api,
  forecastId,
  groups,
  onSignIn,
  onCreated,
  onClose,
}: {
  api: WfmApi;
  forecastId: string | null;
  groups: PlanningGroup[];
  onSignIn?: () => void;
  onCreated(id: string): void;
  onClose(): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const [step, setStep] = useState<Step>(forecastId ? 2 : 1);
  const [detail, setDetail] = useState<ForecastDetail>();
  const [loadError, setLoadError] = useState<unknown>();
  const [round, setRound] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // a new step replaces the page content: the heading takes focus so the move is announced
  useEffect(() => {
    const frame = requestAnimationFrame(() => heading.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [step]);
  const leave = () => (dirty ? setLeaving(true) : onClose());
  useEffect(() => {
    if (!forecastId) return;
    let active = true;
    setLoadError(undefined);
    api.forecast(forecastId).then(
      (value) => active && setDetail(value),
      (error: unknown) => active && setLoadError(error),
    );
    return () => {
      active = false;
    };
  }, [api, forecastId, round]);
  const forecast = detail?.forecast;
  const steps: [Step, string][] = [
    [1, t('forecasts.steps.setup')],
    [2, t('forecasts.steps.volume')],
    [3, t('forecasts.steps.staffing')],
    [4, t('forecasts.steps.confirm')],
  ];
  const go = (next: Step) => {
    if (dirty) {
      toastQueue.add(
        { title: t('forecasts.volume.unsavedFirst'), tone: 'attention' },
        { timeout: TOAST_MS },
      );
      return;
    }
    setStep(next);
  };
  return (
    <main className="wfm-root wfm-wizard">
      <nav aria-label={t('forecasts.breadcrumb')}>
        <ol className="wfm-breadcrumb">
          <li>
            <Button variant="ghost" size="sm" onPress={leave}>
              {t('forecasts.title')}
            </Button>
          </li>
          <li aria-current="page">{forecast?.name ?? t('forecasts.newTitle')}</li>
        </ol>
      </nav>
      <header className="wfm-editor-head">
        <div className="wfm-head">
          <h1 ref={heading} tabIndex={-1}>
            {forecast?.name ?? t('forecasts.newTitle')}
          </h1>
          {forecast ? (
            <div className="wfm-chips">
              <StatusBadge status={forecast.status} />
              <span className="wfm-muted">
                {t('forecasts.list.range', {
                  from: format.date(forecast.startDate),
                  to: format.date(forecast.endDate),
                })}
                {' · '}
                {groupName(groups, forecast.groupId)}
              </span>
            </div>
          ) : (
            <p className="wfm-muted">{t('forecasts.newScope')}</p>
          )}
        </div>
      </header>
      <ol className="wfm-stepper" aria-label={t('forecasts.steps.label')}>
        {steps.map(([number, label]) => (
          <li key={number}>
            <Button
              variant={number === step ? 'primary' : 'secondary'}
              size="sm"
              isDisabled={!forecast && number !== 1}
              aria-current={number === step ? 'step' : undefined}
              onPress={() => go(number)}
            >
              {t('forecasts.steps.item', { number, label })}
            </Button>
          </li>
        ))}
      </ol>
      {loadError ? (
        <LoadAlert
          error={loadError}
          onRetry={() => setRound((value) => value + 1)}
          onSignIn={onSignIn}
        />
      ) : null}
      {forecastId && !detail && !loadError ? <ListSkeleton label={t('loading')} rows={6} /> : null}
      {step === 1 ? (
        <SetupStep
          api={api}
          groups={groups}
          detail={detail}
          onCreated={(created) => {
            setDetail(created);
            done(t('forecasts.setup.created'));
            onCreated(created.forecast.id);
          }}
          onSaved={(saved) => {
            setDetail(saved);
            setStep(2);
          }}
          onCancel={leave}
        />
      ) : null}
      {step === 2 && detail ? (
        <VolumeStep
          api={api}
          detail={detail}
          onChange={setDetail}
          onDirty={setDirty}
          onNext={() => go(3)}
          onBack={() => go(1)}
        />
      ) : null}
      {step === 3 && detail ? (
        <StaffingStep
          api={api}
          detail={detail}
          onChange={setDetail}
          onNext={() => setStep(4)}
          onBack={() => setStep(2)}
        />
      ) : null}
      {step === 4 && detail ? (
        <ConfirmStep
          api={api}
          detail={detail}
          onStatus={(next) => setDetail({ ...detail, forecast: next })}
          onBack={() => setStep(3)}
          onClose={onClose}
        />
      ) : null}
      <Dialog
        isOpen={leaving}
        role="alertdialog"
        describedBy="wfm-fc-leave-what"
        onOpenChange={setLeaving}
        title={t('forecasts.leave.title')}
        footer={(close) => (
          <>
            <Button variant="secondary" onPress={close}>
              {t('forecasts.leave.stay')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                setLeaving(false);
                onClose();
              }}
            >
              {t('forecasts.leave.discard')}
            </Button>
          </>
        )}
      >
        <p id="wfm-fc-leave-what">{t('forecasts.leave.body')}</p>
      </Dialog>
    </main>
  );
}

function StepNav({ children }: { children: ReactNode }) {
  return <div className="wfm-step-nav">{children}</div>;
}

// ───── step 1: setup ─────

function SetupStep({
  api,
  groups,
  detail,
  onCreated,
  onSaved,
  onCancel,
}: {
  api: WfmApi;
  groups: PlanningGroup[];
  detail?: ForecastDetail;
  onCreated(detail: ForecastDetail): void;
  onSaved(detail: ForecastDetail): void;
  onCancel(): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const forecast = detail?.forecast;
  const usable = groups.filter((group) => group.isActive && group.queueIds.length > 0);
  const [profiles] = useLoad(() => api.forecastProfiles(), 'profiles');
  const [name, setName] = useState(forecast?.name ?? '');
  const [groupId, setGroupId] = useState(forecast?.groupId ?? usable[0]?.id ?? '');
  const [startDate, setStartDate] = useState(
    forecast?.startDate ?? nextMonday(new Date().toISOString().slice(0, 10)),
  );
  const [weeks, setWeeks] = useState(String(forecast?.weeks ?? 4));
  const [historyWeeks, setHistoryWeeks] = useState(String(forecast?.historyWeeks ?? 8));
  const [channels, setChannels] = useState<ForecastChannel[]>(forecast?.channels ?? ['VOICE']);
  const [profileId, setProfileId] = useState(forecast?.profileId ?? GROUP_DEFAULT);
  const [draft, setDraft] = useState<TargetDraft>(forecast ? targetDraft(forecast) : {});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ key: string; field?: string }>();
  const { values, invalid } = readTargets(draft);
  const editable = !forecast || forecastEditable(forecast.status);
  const message = error ? t(`errors.${error.key}` as 'errors.failed') : undefined;
  const at = (field: string) => (error?.field === field ? message : undefined);
  async function create() {
    setSaving(true);
    setError(undefined);
    try {
      onCreated(
        await api.createForecast({
          ...values,
          groupId,
          name: name.trim(),
          startDate,
          weeks: Number(weeks),
          channels,
          historyWeeks: Number(historyWeeks),
          profileId: profileId === GROUP_DEFAULT ? null : profileId,
        }),
      );
    } catch (failure) {
      setError(wfmErrorKey(failure));
    } finally {
      setSaving(false);
    }
  }
  async function save(rerun: boolean) {
    if (!forecast) return;
    setSaving(true);
    setError(undefined);
    try {
      let next = await api.updateForecast(forecast.id, {
        ...values,
        name: name.trim(),
        expectedVersion: forecast.version,
      });
      if (rerun) next = await api.rerunForecast(forecast.id, next.forecast.version);
      done(rerun ? t('forecasts.setup.rerun') : t('forecasts.setup.saved'));
      onSaved(next);
    } catch (failure) {
      setError(wfmErrorKey(failure));
    } finally {
      setSaving(false);
    }
  }
  const valid =
    name.trim() &&
    groupId &&
    /^\d{4}-\d{2}-\d{2}$/.test(startDate) &&
    channels.length > 0 &&
    invalid === undefined;
  // the buttons stay pressable: a press with a field missing says which one under it
  const [tried, setTried] = useState(false);
  const missing = {
    name: tried && !name.trim(),
    groupId: tried && !groupId,
    startDate: tried && !/^\d{4}-\d{2}-\d{2}$/.test(startDate),
    channels: tried && channels.length === 0,
  };
  const attempt = (work: () => Promise<void>) => () => {
    if (!valid) {
      setTried(true);
      return;
    }
    void work();
  };
  const thin = forecast && forecast.historyWeeksUsed < MODEL_HISTORY_WEEKS;
  return (
    <div className="wfm-forecast-body">
      <div className="wfm-form">
        <section className="wfm-fieldset" aria-labelledby="wfm-fc-scope">
          <h2 id="wfm-fc-scope" className="wfm-subhead">
            {t('forecasts.setup.scopeTitle')}
          </h2>
          <div className="wfm-form-grid">
            <TextField
              label={t('forecasts.list.name')}
              value={name}
              onChange={setName}
              isRequired
              isDisabled={!editable}
              isInvalid={missing.name || error?.field === 'name'}
              errorMessage={missing.name ? t('forecasts.setup.nameRequired') : at('name')}
            />
            <Select
              label={t('forecasts.group')}
              description={t('forecasts.setup.groupHint')}
              isDisabled={!!forecast}
              options={(forecast ? groups : usable).map((group) => ({
                id: group.id,
                label: group.name,
              }))}
              selectedKey={groupId || null}
              onSelectionChange={(key) => setGroupId(String(key))}
              isRequired
              isInvalid={missing.groupId || error?.field === 'groupId'}
              errorMessage={missing.groupId ? t('forecasts.setup.groupRequired') : at('groupId')}
            />
            <TextField
              label={t('forecasts.setup.start')}
              type="date"
              value={startDate}
              onChange={setStartDate}
              isRequired
              isDisabled={!!forecast}
              isInvalid={missing.startDate || error?.field === 'startDate'}
              errorMessage={
                missing.startDate ? t('forecasts.setup.startRequired') : at('startDate')
              }
            />
            <Select
              label={t('forecasts.setup.weeks')}
              isDisabled={!!forecast}
              options={[1, 2, 3, 4].map((value) => ({
                id: String(value),
                label: t('forecasts.setup.weekCount', { count: value }),
              }))}
              selectedKey={weeks}
              onSelectionChange={(key) => setWeeks(String(key))}
            />
          </div>
          <fieldset className="wfm-checkrow">
            <legend>{t('forecasts.list.channels')}</legend>
            {FORECAST_CHANNELS.map((channel) => (
              <Checkbox
                key={channel}
                isDisabled={!!forecast}
                isSelected={channels.includes(channel)}
                onChange={(on) =>
                  setChannels((current) =>
                    on ? [...current, channel] : current.filter((value) => value !== channel),
                  )
                }
              >
                {t(`forecasts.channel.${channel}`)}
              </Checkbox>
            ))}
          </fieldset>
          {missing.channels || at('channels') ? (
            <p role="alert" className="wfm-error">
              {missing.channels ? t('forecasts.setup.channelsRequired') : at('channels')}
            </p>
          ) : null}
        </section>
        <section className="wfm-fieldset" aria-labelledby="wfm-fc-model">
          <h2 id="wfm-fc-model" className="wfm-subhead">
            {t('forecasts.setup.modelTitle')}
          </h2>
          <p className="wfm-muted">{t('forecasts.setup.modelHint')}</p>
          <Select
            className="wfm-filter-select"
            label={t('forecasts.setup.historyWeeks')}
            isDisabled={!!forecast}
            options={[4, 6, 8, 10, 13].map((value) => ({
              id: String(value),
              label: t('forecasts.setup.weekCount', { count: value }),
            }))}
            selectedKey={historyWeeks}
            onSelectionChange={(key) => setHistoryWeeks(String(key))}
          />
        </section>
        <section className="wfm-fieldset" aria-labelledby="wfm-fc-targets">
          <h2 id="wfm-fc-targets" className="wfm-subhead">
            {t('forecasts.setup.targetsTitle')}
          </h2>
          {!forecast ? (
            <Select
              className="wfm-filter-select"
              label={t('forecasts.setup.profile')}
              options={[
                { id: GROUP_DEFAULT, label: t('forecasts.setup.noProfile') },
                ...(profiles.data?.items ?? []).map((profile) => ({
                  id: profile.id,
                  label: profile.name,
                })),
              ]}
              selectedKey={profileId}
              onSelectionChange={(key) => setProfileId(String(key))}
            />
          ) : null}
          <TargetFields
            draft={draft}
            onChange={setDraft}
            invalid={invalid}
            serverField={error?.field}
            serverMessage={message}
            blankHint={forecast ? undefined : t('forecasts.setup.blankTarget')}
          />
        </section>
        {message &&
        !['name', 'groupId', 'startDate', 'channels'].includes(error?.field ?? '') &&
        !(error?.field && error.field in TARGET_LIMITS) ? (
          <p role="alert" className="wfm-error">
            {message}
          </p>
        ) : null}
        <StepNav>
          <Button variant="secondary" onPress={onCancel}>
            {t('cancel')}
          </Button>
          {forecast ? (
            <>
              <Button
                variant="secondary"
                isDisabled={saving || !editable}
                onPress={attempt(() => save(true))}
              >
                {t('forecasts.setup.rerunButton')}
              </Button>
              <Button
                variant="primary"
                isDisabled={saving || !editable}
                onPress={attempt(() => save(false))}
              >
                {t('forecasts.setup.saveNext')}
              </Button>
            </>
          ) : (
            <Button variant="primary" isDisabled={saving} onPress={attempt(create)}>
              {saving ? t('forecasts.setup.running') : t('forecasts.setup.run')}
            </Button>
          )}
        </StepNav>
      </div>
      <aside className="wfm-side">
        <section className="wfm-card">
          <h2 className="wfm-subhead">{t('forecasts.setup.readiness')}</h2>
          {forecast ? (
            <>
              <p>
                {t('forecasts.setup.historyDays', {
                  days: format.whole(forecast.historyDays),
                  weeks: format.whole(forecast.historyWeeksUsed),
                })}
              </p>
              {thin ? (
                <p className="wfm-warn">
                  <Badge tone="attention">{t('forecasts.setup.thinBadge')}</Badge>{' '}
                  {t('forecasts.setup.thin')}
                </p>
              ) : (
                <Badge tone="success">{t('forecasts.setup.enough')}</Badge>
              )}
              {forecast.lastRunAt ? (
                <p className="wfm-muted">
                  {t('forecasts.setup.lastRun', { when: format.stamp(forecast.lastRunAt) })}
                </p>
              ) : null}
            </>
          ) : (
            <p className="wfm-muted">{t('forecasts.setup.readinessNew')}</p>
          )}
        </section>
        <section className="wfm-card">
          <h2 className="wfm-subhead">{t('forecasts.setup.noHistoryTitle')}</h2>
          <p className="wfm-muted">{t('forecasts.setup.noHistory')}</p>
        </section>
      </aside>
    </div>
  );
}

// ───── step 2: volume and handle time ─────

type Draft = { volume?: string; aht?: string };
const draftKey = (channel: ForecastChannel, intervalStart: string) => `${channel}|${intervalStart}`;

function VolumeStep({
  api,
  detail,
  onChange,
  onDirty,
  onNext,
  onBack,
}: {
  api: WfmApi;
  detail: ForecastDetail;
  onChange(detail: ForecastDetail): void;
  onDirty(dirty: boolean): void;
  onNext(): void;
  onBack(): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const forecast = detail.forecast;
  const dates = useMemo(() => forecastDates(forecast), [forecast]);
  const [channel, setChannel] = useState<ForecastChannel>(forecast.channels[0] ?? 'VOICE');
  const [date, setDate] = useState(dates[0] ?? forecast.startDate);
  const [metric, setMetric] = useState<'volume' | 'aht'>('volume');
  const [drafts, setDrafts] = useState<Map<string, Draft>>(new Map());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const editable = forecastEditable(forecast.status);
  const slots = dayIntervals(detail.intervals, channel, date);
  const pending = [...drafts.entries()];
  useEffect(() => onDirty(drafts.size > 0), [drafts, onDirty]);
  const invalidDraft = pending.some(
    ([, value]) =>
      (value.volume !== undefined && volumeOf(value.volume) === undefined) ||
      (value.aht !== undefined && ahtOf(value.aht) === undefined),
  );
  function setDraft(slotKey: string, patch: Draft) {
    setDrafts((current) => {
      const next = new Map(current);
      next.set(slotKey, { ...current.get(slotKey), ...patch });
      return next;
    });
  }
  async function saveEdits() {
    const changes: IntervalEdit[] = pending.map(([slotKey, value]) => {
      const [slotChannel, intervalStart] = slotKey.split('|') as [ForecastChannel, string];
      return {
        channel: slotChannel,
        intervalStart,
        ...(value.volume !== undefined ? { volume: volumeOf(value.volume) } : {}),
        ...(value.aht !== undefined ? { ahtSec: ahtOf(value.aht) } : {}),
      };
    });
    setSaving(true);
    setError(undefined);
    try {
      onChange(
        await api.editForecastIntervals(forecast.id, {
          expectedVersion: forecast.version,
          changes,
        }),
      );
      setDrafts(new Map());
      done(t('forecasts.volume.saved', { count: changes.length }));
    } catch (failure) {
      setError(t(`errors.${wfmErrorKey(failure).key}`));
    } finally {
      setSaving(false);
    }
  }
  const total = volumeTotal(detail.intervals, { channel });
  const dayTotal = volumeTotal(detail.intervals, { channel, dateLocal: date });
  const accuracy = detail.accuracy.byChannel.find((row) => row.channel === channel);
  const unit = channel === 'VOICE' ? t('forecasts.volume.calls') : t('forecasts.volume.contacts');
  return (
    <div className="wfm-forecast-body">
      <div className="wfm-form">
        <div className="wfm-toolbar wfm-toolbar-start wfm-toolbar-compact">
          <Select
            className="wfm-filter-select"
            label={t('forecasts.volume.channel')}
            options={forecast.channels.map((value) => ({
              id: value,
              label: t(`forecasts.channel.${value}`),
            }))}
            selectedKey={channel}
            onSelectionChange={(key) => setChannel(key as ForecastChannel)}
          />
          <Select
            className="wfm-filter-select"
            label={t('forecasts.volume.day')}
            options={dates.map((value) => ({ id: value, label: format.day(value) }))}
            selectedKey={date}
            onSelectionChange={(key) => setDate(String(key))}
          />
          <Select
            className="wfm-filter-select"
            label={t('forecasts.volume.show')}
            options={[
              { id: 'volume', label: t('forecasts.volume.volume') },
              { id: 'aht', label: t('forecasts.volume.aht') },
            ]}
            selectedKey={metric}
            onSelectionChange={(key) => setMetric(key as 'volume' | 'aht')}
          />
        </div>
        <StepNav>
          <Button variant="secondary" onPress={onBack}>
            {t('forecasts.volume.backToSetup')}
          </Button>
          <Button variant="primary" onPress={onNext}>
            {t('forecasts.volume.next')}
          </Button>
        </StepNav>
        <section className="wfm-card">
          <h2 className="wfm-subhead">
            {metric === 'volume'
              ? t('forecasts.volume.chartVolume', {
                  channel: t(`forecasts.channel.${channel}`),
                  day: format.day(date),
                })
              : t('forecasts.volume.chartAht', {
                  channel: t(`forecasts.channel.${channel}`),
                  day: format.day(date),
                })}
          </h2>
          <p className="wfm-muted">
            {t('forecasts.volume.dayTotal', {
              volume: format.whole(dayTotal.volume),
              unit,
              aht: ahtText(dayTotal.ahtSec),
            })}
          </p>
          <IntervalBars
            title={
              metric === 'volume'
                ? t('forecasts.volume.chartVolume', {
                    channel: t(`forecasts.channel.${channel}`),
                    day: format.day(date),
                  })
                : t('forecasts.volume.chartAht', {
                    channel: t(`forecasts.channel.${channel}`),
                    day: format.day(date),
                  })
            }
            caption={t('forecasts.volume.chartCaption')}
            points={slots.map((slot) => ({
              minuteLocal: slot.minuteLocal,
              value: metric === 'volume' ? slot.volume : slot.ahtSec,
            }))}
            valueText={(value) => (metric === 'volume' ? format.number(value) : ahtText(value))}
          />
        </section>
        <section className="wfm-card" aria-labelledby="wfm-fc-values">
          <div className="wfm-toolbar">
            <h2 id="wfm-fc-values" className="wfm-subhead">
              {t('forecasts.volume.valuesTitle')}
            </h2>
            <div className="wfm-chips">
              {drafts.size > 0 ? (
                <>
                  <span className="wfm-muted" role="status">
                    {t('forecasts.volume.pending', { count: drafts.size })}
                  </span>
                  <Button variant="secondary" size="sm" onPress={() => setDrafts(new Map())}>
                    {t('forecasts.volume.discard')}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    isDisabled={saving || invalidDraft}
                    onPress={() => void saveEdits()}
                  >
                    {t('forecasts.volume.save')}
                  </Button>
                </>
              ) : (
                <span className="wfm-muted">{t('forecasts.volume.editHint')}</span>
              )}
            </div>
          </div>
          {error ? (
            <p role="alert" className="wfm-error">
              {error}
            </p>
          ) : null}
          {editable ? (
            <a
              className="wfm-skip"
              href="#wfm-fc-after-table"
              onClick={(event) => {
                event.preventDefault();
                document.getElementById('wfm-fc-after-table')?.focus();
              }}
            >
              {t('forecasts.volume.skipTable')}
            </a>
          ) : null}
          <div className="wfm-interval-scroll">
            <table className="wfm-interval-table">
              <caption className="wfm-visually-hidden">
                {t('forecasts.volume.tableCaption', {
                  channel: t(`forecasts.channel.${channel}`),
                  day: format.day(date),
                })}
              </caption>
              <thead>
                <tr>
                  <th scope="col">{t('forecasts.volume.time')}</th>
                  <th scope="col">{t('forecasts.volume.volume')}</th>
                  <th scope="col">{t('forecasts.volume.ahtShort')}</th>
                  <th scope="col">{t('forecasts.volume.source')}</th>
                </tr>
              </thead>
              <tbody>
                {slots.map((slot) => {
                  const slotKey = draftKey(slot.channel, slot.intervalStart);
                  const value = drafts.get(slotKey);
                  const time = minuteLabel(slot.minuteLocal);
                  const volumeText = value?.volume ?? String(slot.volume);
                  const ahtTextValue = value?.aht ?? ahtText(slot.ahtSec);
                  const badVolume =
                    value?.volume !== undefined && volumeOf(value.volume) === undefined;
                  const badAht = value?.aht !== undefined && ahtOf(value.aht) === undefined;
                  return (
                    <tr key={slot.intervalStart} data-edited={value ? true : undefined}>
                      <th scope="row" className="wfm-num">
                        {time}
                      </th>
                      <td>
                        <TextField
                          aria-label={t('forecasts.volume.volumeAt', { time })}
                          inputMode="decimal"
                          className="wfm-cell-input"
                          isDisabled={!editable}
                          value={volumeText}
                          isInvalid={badVolume}
                          errorMessage={badVolume ? t('forecasts.volume.volumeRange') : undefined}
                          onChange={(text) => setDraft(slotKey, { volume: text })}
                        />
                      </td>
                      <td>
                        <TextField
                          aria-label={t('forecasts.volume.ahtAt', { time })}
                          className="wfm-cell-input"
                          isDisabled={!editable}
                          value={ahtTextValue}
                          isInvalid={badAht}
                          errorMessage={badAht ? t('forecasts.volume.ahtRange') : undefined}
                          onChange={(text) => setDraft(slotKey, { aht: text })}
                        />
                      </td>
                      <td>
                        {slot.source === 'MODEL' ? (
                          <span className="wfm-muted">{t('forecasts.source.MODEL')}</span>
                        ) : (
                          <Badge tone={slot.source === 'MANUAL' ? 'attention' : 'info'}>
                            {t(`forecasts.source.${slot.source}`)}
                          </Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </div>
      <aside className="wfm-side">
        <span id="wfm-fc-after-table" tabIndex={-1} className="wfm-visually-hidden">
          {t('forecasts.volume.sideStart')}
        </span>
        {editable ? (
          <BulkEditCard
            api={api}
            detail={detail}
            channel={channel}
            date={date}
            dates={dates}
            blocked={drafts.size > 0}
            onChange={onChange}
          />
        ) : null}
        <section className="wfm-card">
          <h2 className="wfm-subhead">{t('forecasts.volume.summary')}</h2>
          <dl className="wfm-kv">
            <dt>
              {t('forecasts.volume.totalVolume', { channel: t(`forecasts.channel.${channel}`) })}
            </dt>
            <dd className="wfm-num">{format.whole(total.volume)}</dd>
            <dt>{t('forecasts.volume.avgAht')}</dt>
            <dd className="wfm-num">{ahtText(total.ahtSec)}</dd>
            <dt>{t('forecasts.volume.sources')}</dt>
            <dd>
              {t('forecasts.volume.sourceCounts', {
                manual: format.whole(total.manual),
                imported: format.whole(total.imported),
                all: format.whole(total.intervals),
              })}
            </dd>
            <dt>{t('forecasts.volume.history')}</dt>
            <dd>
              {t('forecasts.setup.historyDays', {
                days: format.whole(forecast.historyDays),
                weeks: format.whole(forecast.historyWeeksUsed),
              })}
            </dd>
            <dt>{t('forecasts.volume.accuracy')}</dt>
            <dd>
              {accuracy?.wapePct !== null && accuracy?.wapePct !== undefined
                ? t('forecasts.volume.wape', { pct: format.number(accuracy.wapePct) })
                : t('forecasts.volume.noAccuracy')}
            </dd>
          </dl>
        </section>
      </aside>
    </div>
  );
}

function BulkEditCard({
  api,
  detail,
  channel,
  date,
  dates,
  blocked,
  onChange,
}: {
  api: WfmApi;
  detail: ForecastDetail;
  channel: ForecastChannel;
  date: string;
  dates: string[];
  blocked: boolean;
  onChange(detail: ForecastDetail): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const [kind, setKind] = useState<BulkEditInput['kind']>('SCALE');
  const [fromDate, setFromDate] = useState(date);
  const [toDate, setToDate] = useState(date);
  const [fromTime, setFromTime] = useState('08:00');
  const [toTime, setToTime] = useState('18:00');
  const [volume, setVolume] = useState('');
  const [aht, setAht] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setFromDate(date);
    setToDate(date);
  }, [date]);
  const fromMinute = minuteOf(fromTime);
  const toMinute = minuteOf(toTime);
  const pct = (text: string, min: number) => {
    const trimmed = text.trim().replace('−', '-');
    if (!trimmed) return undefined;
    const value = /^[+-]?\d{1,4}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    return value < min || value > 1000 ? Number.NaN : value;
  };
  const volumeValue =
    kind === 'SCALE' ? pct(volume, -100) : kind === 'SET' ? volumeOf(volume) : undefined;
  const ahtValue = kind === 'SCALE' ? pct(aht, -90) : kind === 'SET' ? ahtOf(aht) : undefined;
  const badVolume =
    volume.trim() !== '' && (volumeValue === undefined || Number.isNaN(volumeValue));
  const badAht = aht.trim() !== '' && (ahtValue === undefined || Number.isNaN(ahtValue));
  const badTime = fromMinute === undefined || toMinute === undefined || fromMinute >= toMinute;
  const valid =
    !badTime &&
    fromDate <= toDate &&
    !badVolume &&
    !badAht &&
    (kind === 'RESET' || volumeValue !== undefined || ahtValue !== undefined);
  async function apply() {
    const selection = bulkSelection(
      channel,
      { fromDate, toDate },
      { fromMinute: fromMinute!, toMinute: toMinute! },
    );
    const input: BulkEditInput =
      kind === 'SCALE'
        ? { kind, selection, volumePct: volumeValue, ahtPct: ahtValue }
        : kind === 'SET'
          ? { kind, selection, volume: volumeValue, ahtSec: ahtValue }
          : { kind, selection };
    setSaving(true);
    setError(undefined);
    try {
      onChange(
        await api.bulkEditForecast(detail.forecast.id, {
          ...input,
          expectedVersion: detail.forecast.version,
        }),
      );
      done(t('forecasts.bulk.applied'));
      setVolume('');
      setAht('');
    } catch (failure) {
      setError(t(`errors.${wfmErrorKey(failure).key}`));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="wfm-card" aria-labelledby="wfm-fc-bulk">
      <h2 id="wfm-fc-bulk" className="wfm-subhead">
        {t('forecasts.bulk.title')}
      </h2>
      <p className="wfm-muted">
        {t('forecasts.bulk.hint', { channel: t(`forecasts.channel.${channel}`) })}
      </p>
      <div className="wfm-form">
        <Select
          label={t('forecasts.bulk.kind')}
          options={[
            { id: 'SCALE', label: t('forecasts.bulk.SCALE') },
            { id: 'SET', label: t('forecasts.bulk.SET') },
            { id: 'RESET', label: t('forecasts.bulk.RESET') },
          ]}
          selectedKey={kind}
          onSelectionChange={(key) => {
            setKind(key as BulkEditInput['kind']);
            setVolume('');
            setAht('');
          }}
        />
        <div className="wfm-form-grid">
          <Select
            label={t('forecasts.bulk.fromDate')}
            options={dates.map((value) => ({ id: value, label: format.day(value) }))}
            selectedKey={fromDate}
            onSelectionChange={(key) => setFromDate(String(key))}
          />
          <Select
            label={t('forecasts.bulk.toDate')}
            options={dates.map((value) => ({ id: value, label: format.day(value) }))}
            selectedKey={toDate}
            onSelectionChange={(key) => setToDate(String(key))}
            errorMessage={fromDate > toDate ? t('errors.periodBackwards') : undefined}
          />
          <TextField
            label={t('forecasts.bulk.fromTime')}
            value={fromTime}
            onChange={setFromTime}
            isInvalid={badTime}
            errorMessage={badTime ? t('forecasts.bulk.timeRange') : undefined}
          />
          <TextField label={t('forecasts.bulk.toTime')} value={toTime} onChange={setToTime} />
        </div>
        {kind !== 'RESET' ? (
          <div className="wfm-form-grid">
            <TextField
              label={
                kind === 'SCALE' ? t('forecasts.bulk.volumePct') : t('forecasts.bulk.volumeSet')
              }
              inputMode={kind === 'SCALE' ? 'text' : 'decimal'}
              value={volume}
              onChange={setVolume}
              isInvalid={badVolume}
              errorMessage={badVolume ? t('forecasts.bulk.badValue') : undefined}
            />
            <TextField
              label={kind === 'SCALE' ? t('forecasts.bulk.ahtPct') : t('forecasts.bulk.ahtSet')}
              value={aht}
              onChange={setAht}
              isInvalid={badAht}
              errorMessage={badAht ? t('forecasts.bulk.badValue') : undefined}
            />
          </div>
        ) : (
          <p className="wfm-muted">{t('forecasts.bulk.resetHint')}</p>
        )}
        {blocked ? <p className="wfm-muted">{t('forecasts.bulk.saveFirst')}</p> : null}
        {error ? (
          <p role="alert" className="wfm-error">
            {error}
          </p>
        ) : null}
        <Button
          variant="secondary"
          isDisabled={saving || blocked || !valid}
          onPress={() => void apply()}
        >
          {t('forecasts.bulk.apply')}
        </Button>
      </div>
    </section>
  );
}

// ───── step 3: the people it needs ─────

function StaffingStep({
  api,
  detail,
  onChange,
  onNext,
  onBack,
}: {
  api: WfmApi;
  detail: ForecastDetail;
  onChange(detail: ForecastDetail): void;
  onNext(): void;
  onBack(): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const forecast = detail.forecast;
  const dates = useMemo(() => forecastDates(forecast), [forecast]);
  const [date, setDate] = useState(dates[0] ?? forecast.startDate);
  const [draft, setDraft] = useState<TargetDraft>(targetDraft(forecast));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ key: string; field?: string }>();
  const { values, invalid } = readTargets(draft);
  const editable = forecastEditable(forecast.status);
  const points = dayStaffing(detail, date);
  const summary = staffingSummary(points);
  const sl = daySl(detail.requirements, detail.intervals, date);
  const changed = (Object.keys(values) as TargetKey[]).some((key) => values[key] !== forecast[key]);
  async function restaff() {
    setSaving(true);
    setError(undefined);
    try {
      onChange(
        await api.updateForecast(forecast.id, { ...values, expectedVersion: forecast.version }),
      );
      done(t('forecasts.staffing.restaffed'));
    } catch (failure) {
      setError(wfmErrorKey(failure));
    } finally {
      setSaving(false);
    }
  }
  const message = error ? t(`errors.${error.key}` as 'errors.failed') : undefined;
  const busy = points.filter((point) => point.scheduled > 0 || point.volume > 0);
  return (
    <div className="wfm-forecast-body">
      <div className="wfm-form">
        <div className="wfm-toolbar">
          <Select
            className="wfm-filter-select"
            label={t('forecasts.volume.day')}
            options={dates.map((value) => ({ id: value, label: format.day(value) }))}
            selectedKey={date}
            onSelectionChange={(key) => setDate(String(key))}
          />
        </div>
        <section className="wfm-card">
          <h2 className="wfm-subhead">
            {t('forecasts.staffing.chartTitle', { day: format.day(date) })}
          </h2>
          <p className="wfm-muted">{t('forecasts.staffing.meaning')}</p>
          <IntervalBars
            title={t('forecasts.staffing.chartTitle', { day: format.day(date) })}
            caption={t('forecasts.staffing.chartCaption')}
            points={points.map((point) => ({
              minuteLocal: point.minuteLocal,
              value: point.scheduled,
            }))}
            valueText={(value) => format.whole(value)}
          />
          <ul className="wfm-cards">
            <li className="wfm-card">
              <span className="wfm-card-value wfm-num">{format.whole(summary.peakOnFloor)}</span>
              <span className="wfm-card-label">
                {summary.peakOnFloorAt !== null
                  ? t('forecasts.staffing.peakFloorAt', {
                      time: minuteLabel(summary.peakOnFloorAt),
                    })
                  : t('forecasts.staffing.peakFloor')}
              </span>
            </li>
            <li className="wfm-card">
              <span className="wfm-card-value wfm-num">{format.whole(summary.peakScheduled)}</span>
              <span className="wfm-card-label">{t('forecasts.staffing.peakScheduled')}</span>
            </li>
            <li className="wfm-card">
              <span className="wfm-card-value wfm-num">{format.number(summary.personHours)}</span>
              <span className="wfm-card-label">
                {t('forecasts.staffing.personHours', {
                  people: format.number(summary.personHours / 8),
                })}
              </span>
            </li>
            <li className="wfm-card">
              <span className="wfm-card-value wfm-num">
                {sl === null ? '—' : `${format.number(sl)}%`}
              </span>
              <span className="wfm-card-label">{t('forecasts.staffing.expectedSl')}</span>
            </li>
          </ul>
          {busy.length ? (
            <div className="wfm-interval-scroll">
              <table className="wfm-interval-table">
                <caption className="wfm-visually-hidden">
                  {t('forecasts.staffing.tableCaption', { day: format.day(date) })}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{t('forecasts.volume.time')}</th>
                    <th scope="col" className="wfm-num-col">
                      {t('forecasts.staffing.volumeAll')}
                    </th>
                    <th scope="col" className="wfm-num-col">
                      {t('forecasts.staffing.onFloor')}
                    </th>
                    <th scope="col" className="wfm-num-col">
                      {t('forecasts.staffing.scheduled')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {busy.map((point) => (
                    <tr key={point.intervalStart}>
                      <th scope="row" className="wfm-num">
                        {minuteLabel(point.minuteLocal)}
                      </th>
                      <td className="wfm-num">{format.number(point.volume)}</td>
                      <td className="wfm-num">{format.whole(point.onFloor)}</td>
                      <td className="wfm-num">{format.whole(point.scheduled)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="wfm-empty">{t('forecasts.staffing.noWork')}</p>
          )}
        </section>
        <section className="wfm-card" aria-labelledby="wfm-fc-week">
          <h2 id="wfm-fc-week" className="wfm-subhead">
            {t('forecasts.staffing.weekTitle')}
          </h2>
          <div className="wfm-scroll">
            <table className="wfm-interval-table">
              <thead>
                <tr>
                  <th scope="col">{t('forecasts.volume.day')}</th>
                  <th scope="col" className="wfm-num-col">
                    {t('forecasts.staffing.volumeAll')}
                  </th>
                  <th scope="col" className="wfm-num-col">
                    {t('forecasts.staffing.peakFloor')}
                  </th>
                  <th scope="col" className="wfm-num-col">
                    {t('forecasts.staffing.peakScheduled')}
                  </th>
                  <th scope="col" className="wfm-num-col">
                    {t('forecasts.staffing.hours')}
                  </th>
                  <th scope="col" className="wfm-num-col">
                    {t('forecasts.staffing.expectedSl')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {dates.map((value) => {
                  const day = staffingSummary(dayStaffing(detail, value));
                  const daySlValue = daySl(detail.requirements, detail.intervals, value);
                  return (
                    <tr key={value} aria-current={value === date ? 'date' : undefined}>
                      <th scope="row">
                        <Button variant="ghost" size="sm" onPress={() => setDate(value)}>
                          {format.day(value)}
                        </Button>
                      </th>
                      <td className="wfm-num">{format.whole(day.volume)}</td>
                      <td className="wfm-num">{format.whole(day.peakOnFloor)}</td>
                      <td className="wfm-num">{format.whole(day.peakScheduled)}</td>
                      <td className="wfm-num">{format.number(day.personHours)}</td>
                      <td className="wfm-num">
                        {daySlValue === null ? '—' : `${format.number(daySlValue)}%`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        <StepNav>
          <Button variant="secondary" onPress={onBack}>
            {t('forecasts.back')}
          </Button>
          <Button variant="primary" onPress={onNext}>
            {t('forecasts.staffing.next')}
          </Button>
        </StepNav>
      </div>
      <aside className="wfm-side">
        <section className="wfm-card" aria-labelledby="wfm-fc-staff-targets">
          <h2 id="wfm-fc-staff-targets" className="wfm-subhead">
            {t('forecasts.staffing.targetsTitle')}
          </h2>
          <p className="wfm-muted">{t('forecasts.staffing.targetsHint')}</p>
          <TargetFields
            draft={draft}
            onChange={setDraft}
            invalid={invalid}
            serverField={error?.field}
            serverMessage={message}
          />
          {message && !(error?.field && error.field in TARGET_LIMITS) ? (
            <p role="alert" className="wfm-error">
              {message}
            </p>
          ) : null}
          <Button
            variant="secondary"
            isDisabled={saving || !editable || !changed || invalid !== undefined}
            onPress={() => void restaff()}
          >
            {t('forecasts.staffing.recalculate')}
          </Button>
        </section>
        <section className="wfm-card">
          <h2 className="wfm-subhead">{t('forecasts.staffing.methodTitle')}</h2>
          <dl className="wfm-kv">
            <dt>{t('forecasts.staffing.methodVoiceTitle')}</dt>
            <dd className="wfm-plain">{t('forecasts.staffing.methodVoice')}</dd>
            <dt>{t('forecasts.staffing.methodChatTitle')}</dt>
            <dd className="wfm-plain">
              {t('forecasts.staffing.methodChat', { count: forecast.chatConcurrency })}
            </dd>
            <dt>{t('forecasts.staffing.methodEmailTitle')}</dt>
            <dd className="wfm-plain">
              {t('forecasts.staffing.methodEmail', { hours: forecast.deferrableSlaHours })}
            </dd>
          </dl>
        </section>
      </aside>
    </div>
  );
}

// ───── step 4: put it to use ─────

function ConfirmStep({
  api,
  detail,
  onStatus,
  onBack,
  onClose,
}: {
  api: WfmApi;
  detail: ForecastDetail;
  onStatus(forecast: Forecast): void;
  onBack(): void;
  onClose(): void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const forecast = detail.forecast;
  const [specialDays] = useLoad(() => api.specialDays(), `special-${forecast.id}`);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [archiving, setArchiving] = useState(false);
  const total = volumeTotal(detail.intervals);
  const inRange = (specialDays.data?.items ?? []).filter(
    (day) =>
      day.dateLocal >= forecast.startDate &&
      day.dateLocal <= forecast.endDate &&
      (day.groupId === null || day.groupId === forecast.groupId),
  );
  const thin = forecast.historyWeeksUsed < MODEL_HISTORY_WEEKS;
  async function setStatus(status: 'READY' | 'IN_USE' | 'ARCHIVED') {
    setSaving(true);
    setError(undefined);
    try {
      const next = await api.setForecastStatus(forecast.id, {
        expectedVersion: forecast.version,
        status,
      });
      onStatus(next);
      done(t(`forecasts.confirm.done.${status}`));
      if (status === 'ARCHIVED') onClose();
    } catch (failure) {
      setError(t(`errors.${wfmErrorKey(failure).key}`));
    } finally {
      setSaving(false);
    }
  }
  const check = (ok: boolean, title: string, note?: string) => (
    <li key={title}>
      <Badge tone={ok ? 'success' : 'attention'}>
        {ok ? t('forecasts.confirm.ok') : t('forecasts.confirm.check')}
      </Badge>
      <span>
        <strong>{title}</strong>
        {note ? <span className="wfm-muted"> · {note}</span> : null}
      </span>
    </li>
  );
  return (
    <div className="wfm-forecast-body">
      <section className="wfm-card" aria-labelledby="wfm-fc-checks">
        <h2 id="wfm-fc-checks" className="wfm-subhead">
          {t('forecasts.confirm.checksTitle')}
        </h2>
        <ul className="wfm-checks">
          {check(
            total.volume > 0,
            total.volume > 0
              ? t('forecasts.confirm.hasVolume', { volume: format.whole(total.volume) })
              : t('forecasts.confirm.noVolume'),
          )}
          {check(
            !thin,
            thin ? t('forecasts.confirm.thin') : t('forecasts.confirm.enough'),
            t('forecasts.setup.historyDays', {
              days: format.whole(forecast.historyDays),
              weeks: format.whole(forecast.historyWeeksUsed),
            }),
          )}
          {check(
            true,
            t('forecasts.confirm.edited', { count: total.manual }),
            total.imported ? t('forecasts.confirm.imported', { count: total.imported }) : undefined,
          )}
          {check(
            true,
            inRange.length
              ? t('forecasts.confirm.special', { count: inRange.length })
              : t('forecasts.confirm.noSpecial'),
            inRange.map((day) => `${format.day(day.dateLocal)} ${day.name}`).join(', ') ||
              undefined,
          )}
        </ul>
      </section>
      <section className="wfm-card" aria-labelledby="wfm-fc-use">
        <h2 id="wfm-fc-use" className="wfm-subhead">
          {t('forecasts.confirm.useTitle')}
        </h2>
        <p>{t(`forecasts.confirm.now.${forecast.status}`)}</p>
        <p className="wfm-muted">{t('forecasts.confirm.useHint')}</p>
        {error ? (
          <p role="alert" className="wfm-error">
            {error}
          </p>
        ) : null}
        <div className="wfm-chips">
          {forecast.status === 'READY' ? (
            <Button variant="primary" isDisabled={saving} onPress={() => void setStatus('IN_USE')}>
              {t('forecasts.confirm.use')}
            </Button>
          ) : null}
          {forecast.status === 'IN_USE' ? (
            <Button variant="secondary" isDisabled={saving} onPress={() => void setStatus('READY')}>
              {t('forecasts.confirm.stop')}
            </Button>
          ) : null}
          {forecast.status !== 'ARCHIVED' ? (
            <Button variant="danger" isDisabled={saving} onPress={() => setArchiving(true)}>
              {t('forecasts.confirm.archive')}
            </Button>
          ) : null}
        </div>
      </section>
      <StepNav>
        <Button variant="secondary" onPress={onBack}>
          {t('forecasts.back')}
        </Button>
        <Button variant="secondary" onPress={onClose}>
          {t('forecasts.confirm.toList')}
        </Button>
      </StepNav>
      <Dialog
        isOpen={archiving}
        role="alertdialog"
        describedBy="wfm-fc-archive"
        onOpenChange={setArchiving}
        title={t('forecasts.confirm.archiveTitle')}
        footer={(close) => (
          <>
            <Button variant="secondary" onPress={close}>
              {t('cancel')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                close();
                void setStatus('ARCHIVED');
              }}
            >
              {t('forecasts.confirm.archive')}
            </Button>
          </>
        )}
      >
        <p id="wfm-fc-archive">{t('forecasts.confirm.archiveWhat', { name: forecast.name })}</p>
      </Dialog>
    </div>
  );
}
