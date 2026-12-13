/**
 * #1201: business hours a flow's BUSINESS_HOURS step reads. A schedule a published flow uses cannot go back to
 * draft; saving one in use asks first, because the change applies to new chats at once.
 * Creating schedules and holidays are not in this round (the API saves the existing ones only).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { isWithinBusinessHours, type WeeklyWindow } from '@d-contact/flow-engine';
import { Badge, Button, Dialog, Select, Switch, TextField, toastQueue } from '@d-contact/ui-react';
import type { BusinessHoursSchedule, FlowApi } from './api.js';
import { flowsHref } from './flows-page.js';
import { errorText } from './labels.js';

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
/** Monday first on screen; the API counts 0 = Sunday */
const DAYS = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAYS = [1, 2, 3, 4, 5];

type State =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; canEdit: boolean; schedules: BusinessHoursSchedule[] };

interface Draft {
  name: string;
  timezone: string;
  status: 'DRAFT' | 'ACTIVE';
  /** per day, in screen order of windows */
  windows: Record<number, { open: string; close: string }[]>;
}

function toDraft(schedule: BusinessHoursSchedule): Draft {
  const windows: Draft['windows'] = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  for (const window of schedule.weekly)
    windows[window.day]!.push({ open: window.open, close: window.close });
  return { name: schedule.name, timezone: schedule.timezone, status: schedule.status, windows };
}

function weekly(draft: Draft): WeeklyWindow[] {
  return DAYS.flatMap((day) => draft.windows[day]!.map((window) => ({ day, ...window })));
}

const minutes = (time: string) =>
  time === '24:00' ? 1440 : Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** problems per day: a time not HH:mm, or windows of that day that overlap */
export function dayProblems(windows: readonly { open: string; close: string }[]) {
  const invalid = windows.map(
    (window) =>
      !TIME.test(window.open) ||
      window.open === '24:00' ||
      !TIME.test(window.close) ||
      window.open === window.close,
  );
  const spans = windows
    .map((window, index) => ({ window, index }))
    .filter(({ index }) => !invalid[index])
    .map(({ window }) => {
      const open = minutes(window.open);
      const close = minutes(window.close);
      return [open, close <= open ? close + 1440 : close] as const;
    })
    .sort((a, b) => a[0] - b[0]);
  const overlap = spans.some((span, index) => index > 0 && span[0] < spans[index - 1]![1]);
  return { invalid, overlap };
}

function timezones(): string[] {
  const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  const zones = supported ? supported('timeZone') : ['Asia/Bangkok', 'UTC'];
  return zones.includes('Asia/Bangkok') ? zones : ['Asia/Bangkok', ...zones];
}

export function BusinessHoursPage({
  api,
  onOpenFlow,
}: {
  api: FlowApi;
  onOpenFlow: (flowId: string) => void;
}) {
  const { t } = useTranslation('flows');
  const [state, setState] = useState<State>({ status: 'loading' });
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback(() => {
    setState({ status: 'loading' });
    api.businessHours().then(
      (result) => {
        setState({ status: 'ready', ...result });
        setSelectedId((current) => current ?? result.schedules[0]?.id ?? null);
      },
      () => setState({ status: 'error' }),
    );
  }, [api]);
  useEffect(load, [load]);

  const head = (
    <header className="flows-head">
      <div>
        <h1 id="flows-page-title" tabIndex={-1}>
          {t('hours.title')}
        </h1>
        <p>{t('hours.subtitle')}</p>
      </div>
    </header>
  );
  if (state.status === 'loading')
    return (
      <section className="flows-list" aria-busy="true">
        {head}
        <div className="flows-skeleton">
          {Array.from({ length: 7 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      </section>
    );
  if (state.status === 'error')
    return (
      <section className="flows-list">
        {head}
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('hours.loadFailed')}</span>
          <Button size="sm" onPress={load}>
            {t('error.retry')}
          </Button>
        </div>
      </section>
    );
  const schedule = state.schedules.find((candidate) => candidate.id === selectedId);
  return (
    <section className="flows-list">
      {head}
      {!state.canEdit ? (
        <p className="flows-banner" role="note">
          {t('hours.readOnly')}
        </p>
      ) : null}
      {state.schedules.length === 0 ? (
        <div className="flows-empty">
          <p>{t('hours.empty')}</p>
        </div>
      ) : null}
      {state.schedules.length > 1 ? (
        <Select
          className="flows-hours-picker"
          label={t('hours.pickSchedule')}
          selectedKey={selectedId}
          onSelectionChange={(key) => setSelectedId(String(key))}
          options={state.schedules.map((candidate) => ({
            id: candidate.id,
            label: `${candidate.name} · ${t(`hours.status.${candidate.status}`)}`,
          }))}
        />
      ) : null}
      {schedule ? (
        <ScheduleForm
          key={`${schedule.id}:${schedule.updatedAt}`}
          api={api}
          schedule={schedule}
          canEdit={state.canEdit}
          onSaved={load}
          onOpenFlow={onOpenFlow}
        />
      ) : null}
    </section>
  );
}

function ScheduleForm({
  api,
  schedule,
  canEdit,
  onSaved,
  onOpenFlow,
}: {
  api: FlowApi;
  schedule: BusinessHoursSchedule;
  canEdit: boolean;
  onSaved: () => void;
  onOpenFlow: (flowId: string) => void;
}) {
  const { t } = useTranslation('flows');
  const [draft, setDraft] = useState(() => toDraft(schedule));
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = useMemo(timezones, []);
  const problems = useMemo(
    () => Object.fromEntries(DAYS.map((day) => [day, dayProblems(draft.windows[day]!)])),
    [draft],
  );
  const blocked = Object.values(problems).some(
    (problem) => problem.overlap || problem.invalid.some(Boolean),
  );
  const inUse = schedule.usedBy.length > 0;
  const openNow = useMemo(() => {
    if (blocked) return null;
    try {
      return isWithinBusinessHours({ timezone: draft.timezone, weekly: weekly(draft) }, new Date());
    } catch {
      return null;
    }
  }, [draft, blocked]);

  const setDay = (day: number, windows: { open: string; close: string }[]) =>
    setDraft((current) => ({ ...current, windows: { ...current.windows, [day]: windows } }));
  const dayName = (day: number) => t(`hours.day.${day}` as never);

  const save = () => {
    setBusy(true);
    setError(null);
    api
      .saveBusinessHours(schedule.id, {
        name: draft.name.trim(),
        timezone: draft.timezone,
        weekly: weekly(draft),
        status: draft.status,
        expectedUpdatedAt: schedule.updatedAt,
      })
      .then(
        () => {
          setBusy(false);
          setConfirming(false);
          toastQueue.add({ title: t('hours.saved'), tone: 'success' }, { timeout: 4000 });
          onSaved();
        },
        (failure) => {
          setBusy(false);
          setConfirming(false);
          setError(errorText(t, failure));
        },
      );
  };

  return (
    <div className="flows-hours">
      <div className="flows-hours-main">
        <section className="flows-card" aria-labelledby="flows-hours-info">
          <h2 id="flows-hours-info">{t('hours.info')}</h2>
          {canEdit ? (
            <div className="flows-grid-2">
              <TextField
                label={t('hours.name')}
                value={draft.name}
                onChange={(name) => setDraft((current) => ({ ...current, name }))}
                maxLength={80}
              />
              <Select
                label={t('hours.timezone')}
                selectedKey={draft.timezone}
                onSelectionChange={(key) =>
                  setDraft((current) => ({ ...current, timezone: String(key) }))
                }
                options={zones.map((zone) => ({ id: zone, label: zone }))}
              />
            </div>
          ) : (
            <dl className="flows-facts">
              <dt>{t('hours.name')}</dt>
              <dd>{draft.name}</dd>
              <dt>{t('hours.timezone')}</dt>
              <dd>{draft.timezone}</dd>
            </dl>
          )}
        </section>
        <section className="flows-card" aria-labelledby="flows-hours-weekly">
          <div className="flows-card-head">
            <h2 id="flows-hours-weekly">{t('hours.weekly')}</h2>
            {canEdit ? (
              <Button
                size="sm"
                variant="ghost"
                onPress={() =>
                  setDraft((current) => ({
                    ...current,
                    windows: {
                      ...current.windows,
                      ...Object.fromEntries(
                        WEEKDAYS.map((day) => [day, current.windows[1]!.map((w) => ({ ...w }))]),
                      ),
                    },
                  }))
                }
              >
                {t('hours.copyWeekdays')}
              </Button>
            ) : null}
          </div>
          <ul className="flows-days">
            {DAYS.map((day) => {
              const windows = draft.windows[day]!;
              const problem = problems[day]!;
              return (
                <li key={day} className="flows-day">
                  {canEdit ? (
                    <Switch
                      isSelected={windows.length > 0}
                      onChange={(open) =>
                        setDay(day, open ? [{ open: '09:00', close: '18:00' }] : [])
                      }
                      aria-label={t('hours.openDay', { day: dayName(day) })}
                    >
                      {dayName(day)}
                    </Switch>
                  ) : (
                    <span className="flows-day-name">{dayName(day)}</span>
                  )}
                  <div className="flows-day-windows">
                    {windows.length === 0 ? (
                      <span className="flows-muted">{t('hours.closedAllDay')}</span>
                    ) : null}
                    {windows.map((window, index) =>
                      canEdit ? (
                        <div key={index} className="flows-window">
                          <TextField
                            aria-label={t('hours.fromOf', { day: dayName(day), index: index + 1 })}
                            value={window.open}
                            inputMode="numeric"
                            placeholder="09:00"
                            maxLength={5}
                            isInvalid={problem.invalid[index]}
                            onChange={(open) =>
                              setDay(
                                day,
                                windows.map((w, i) => (i === index ? { ...w, open } : w)),
                              )
                            }
                          />
                          <span aria-hidden="true">–</span>
                          <TextField
                            aria-label={t('hours.toOf', { day: dayName(day), index: index + 1 })}
                            value={window.close}
                            inputMode="numeric"
                            placeholder="18:00"
                            maxLength={5}
                            isInvalid={problem.invalid[index]}
                            onChange={(close) =>
                              setDay(
                                day,
                                windows.map((w, i) => (i === index ? { ...w, close } : w)),
                              )
                            }
                          />
                          {!problem.invalid[index] &&
                          minutes(window.close) <= minutes(window.open) ? (
                            <span className="flows-muted">
                              {t('hours.overnight', { time: window.close })}
                            </span>
                          ) : null}
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t('hours.removeWindow', {
                              day: dayName(day),
                              index: index + 1,
                            })}
                            onPress={() =>
                              setDay(
                                day,
                                windows.filter((_, i) => i !== index),
                              )
                            }
                          >
                            ×
                          </Button>
                        </div>
                      ) : (
                        <span key={index} className="flows-numeric">
                          {window.open}–{window.close}
                        </span>
                      ),
                    )}
                    {canEdit && windows.length > 0 && windows.length < 4 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('hours.addWindowOf', { day: dayName(day) })}
                        onPress={() => setDay(day, [...windows, { open: '13:00', close: '17:00' }])}
                      >
                        {t('hours.addWindow')}
                      </Button>
                    ) : null}
                    {problem.invalid.some(Boolean) ? (
                      <span className="flows-row-error">{t('hours.timeInvalid')}</span>
                    ) : problem.overlap ? (
                      <span className="flows-row-error">{t('hours.overlap')}</span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
      <aside className="flows-hours-side">
        <section className="flows-card">
          <h2>{t('hours.status.label')}</h2>
          {canEdit ? (
            <Select
              aria-label={t('hours.status.label')}
              selectedKey={draft.status}
              onSelectionChange={(key) =>
                setDraft((current) => ({ ...current, status: key as Draft['status'] }))
              }
              description={
                inUse && schedule.status === 'ACTIVE'
                  ? t('hours.inUseCannotDraft')
                  : t('hours.draftHelp')
              }
              options={[
                {
                  id: 'DRAFT',
                  label: t('hours.status.DRAFT'),
                  isDisabled: inUse && schedule.status === 'ACTIVE',
                },
                { id: 'ACTIVE', label: t('hours.status.ACTIVE') },
              ]}
            />
          ) : (
            <Badge tone={draft.status === 'ACTIVE' ? 'success' : 'info'}>
              {t(`hours.status.${draft.status}`)}
            </Badge>
          )}
          {openNow !== null ? (
            <p className="flows-now">
              <Badge tone={openNow ? 'success' : 'neutral'}>
                {t(openNow ? 'hours.nowOpen' : 'hours.nowClosed', { zone: draft.timezone })}
              </Badge>
            </p>
          ) : null}
        </section>
        <section className="flows-card">
          <h2>{t('hours.usedBy')}</h2>
          {schedule.usedBy.length === 0 ? (
            <p className="flows-muted">{t('hours.usedByNone')}</p>
          ) : (
            <>
              <ul className="flows-links">
                {schedule.usedBy.map((flow) => (
                  <li key={flow.id}>
                    <a
                      href={flowsHref({ section: 'flows', flowId: flow.id })}
                      onClick={(event) => {
                        event.preventDefault();
                        onOpenFlow(flow.id);
                      }}
                    >
                      {flow.name}
                    </a>
                  </li>
                ))}
              </ul>
              <p className="flows-muted">{t('hours.usedByNote')}</p>
            </>
          )}
        </section>
        {canEdit ? (
          <div className="flows-card flows-actions">
            {error ? (
              <p className="flows-row-error" role="alert">
                {error}
              </p>
            ) : null}
            <Button
              variant="primary"
              isDisabled={busy || blocked || !draft.name.trim()}
              onPress={() => (inUse ? setConfirming(true) : save())}
            >
              {t('hours.save')}
            </Button>
          </div>
        ) : null}
      </aside>
      {confirming ? (
        <Dialog
          isOpen
          onOpenChange={(open) => (!open && !busy ? setConfirming(false) : undefined)}
          title={t('hours.confirmTitle')}
          describedBy="flows-hours-confirm"
          footer={() => (
            <>
              <Button onPress={() => setConfirming(false)} isDisabled={busy}>
                {t('hours.cancel')}
              </Button>
              <Button variant="primary" onPress={save} isDisabled={busy}>
                {t('hours.confirmSubmit')}
              </Button>
            </>
          )}
        >
          <p id="flows-hours-confirm">
            {t('hours.confirm', { flows: schedule.usedBy.map((flow) => flow.name).join(', ') })}
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
