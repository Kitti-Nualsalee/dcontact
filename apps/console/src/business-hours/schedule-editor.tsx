/**
 * #1214: one schedule — its name, time zone, the closure set it observes and the weekly windows.
 * The whole schedule is saved at once; the API checks it again and refuses a copy that is out of date.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button, Select, Switch, TextField, toastQueue } from '@d-contact/ui-react';
import { timezoneOptions } from '@d-contact/agent-pages/wfm/model';
import type { BusinessHoursApi, BusinessHoursList, Schedule } from './api.js';
import {
  focusFirstInvalid,
  focusLater,
  nowText,
  useText,
  userName,
  useUnsavedGuard,
  weeklyLines,
} from './common.js';
import {
  applyToOpenDays,
  businessHoursError,
  DAY_ORDER,
  draftKey,
  hasScheduleProblems,
  NAME_MAX,
  newScheduleDraft,
  sameSchedule,
  scheduleDraft,
  scheduleInput,
  scheduleProblems,
  weeklySummary,
  type BusinessHoursErrorKey,
  type WindowDraft,
} from './model.js';

const NONE = '__none__';
const TOAST_MS = 5000;

export function ScheduleEditor({
  api,
  data,
  schedule,
  onClose,
  onDelete,
}: {
  api: BusinessHoursApi;
  data: BusinessHoursList;
  /** `null` = a new schedule */
  schedule: Schedule | null;
  /** `changed` = the list must be read again */
  onClose(changed: boolean): void;
  onDelete(schedule: Schedule): void;
}) {
  const { t, tx, locale } = useText();
  const headingId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const [baseline] = useState(() =>
    schedule ? scheduleDraft(schedule) : newScheduleDraft(data.defaultTimezone),
  );
  const [draft, setDraft] = useState(baseline);
  const [attempted, setAttempted] = useState(false);
  /** counts the saves that did not go through, so each one moves the focus again */
  const [failed, setFailed] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<{ key: BusinessHoursErrorKey; field?: string }>();
  const canEdit = data.canEdit;
  const problems = scheduleProblems(draft);
  const windowsFull =
    Object.values(draft.days).reduce((total, windows) => total + (windows?.length ?? 0), 0) >=
    data.limits.windowsPerSchedule;
  const invalid = attempted && hasScheduleProblems(problems);
  const dirty = canEdit && !sameSchedule(draft, baseline);
  useUnsavedGuard(dirty);
  useEffect(() => headingRef.current?.focus(), []);
  useEffect(() => {
    // a save that did not go through lands on the first field to fix, or on the message when no field is at fault
    if (failed > 0 && !focusFirstInvalid(rootRef.current)) alertRef.current?.focus();
  }, [failed]);

  const zones = useMemo(() => {
    const list = timezoneOptions();
    const all = list.includes(baseline.timezone) ? list : [baseline.timezone, ...list];
    return all.map((zone) => ({ id: zone, label: zone }));
  }, [baseline.timezone]);
  const closureSets = [
    { id: NONE, label: t('schedules.closureSetNone') },
    ...data.closureSets.map((set) => ({ id: set.id, label: set.name })),
  ];
  // a schedule that a published flow reads cannot go back to a draft: say so instead of failing the save
  const activeLocked = baseline.active && (schedule?.usedBy.length ?? 0) > 0;

  const change = (patch: Partial<typeof draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setFailure(undefined);
  };
  const setDay = (day: number, windows: WindowDraft[]) =>
    change({ days: { ...draft.days, [day]: windows } });
  const addWindow = (day: number) => {
    const windows = draft.days[day] ?? [];
    const key = draftKey();
    setDay(day, [
      ...windows,
      windows.length ? { key, open: '', close: '' } : { key, open: '09:00', close: '18:00' },
    ]);
    window.requestAnimationFrame(() => document.getElementById(`bh-open-${key}`)?.focus());
  };
  const leave = () => {
    if (!dirty || window.confirm(t('discard'))) onClose(false);
  };
  const save = () => {
    setAttempted(true);
    setFailure(undefined);
    if (hasScheduleProblems(problems)) return setFailed((count) => count + 1);
    setSaving(true);
    const input = scheduleInput(draft);
    (schedule ? api.saveSchedule(schedule, input) : api.createSchedule(input)).then(
      () => {
        toastQueue.add(
          { title: t('schedules.saved', { name: input.name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(true);
      },
      (error: unknown) => {
        setSaving(false);
        setFailure(businessHoursError(error));
        setFailed((count) => count + 1);
      },
    );
  };

  const nameError =
    attempted && problems.name
      ? t(`schedules.problems.${problems.name}`)
      : failure?.key === 'NAME_TAKEN'
        ? t('errors.NAME_TAKEN')
        : undefined;
  const stale = failure?.key === 'REVISION_CONFLICT' || failure?.key === 'NOT_FOUND';
  const message = invalid ? t('fixFirst') : failure ? tx(`errors.${failure.key}`) : undefined;
  // a window that is still being typed has no place in the summary
  const summary = weeklyLines(
    weeklySummary(scheduleInput(draft).weekly.filter((window) => window.open && window.close)),
    tx,
  );
  const saved = schedule ? nowText(schedule, new Date(), tx, locale) : undefined;

  return (
    <section ref={rootRef} className="bh-editor" aria-labelledby={headingId}>
      <div className="bh-editor-head">
        <Button variant="ghost" size="sm" onPress={leave}>
          <span aria-hidden="true">←</span> {t('back')}
        </Button>
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>
          {!schedule
            ? t('schedules.addTitle')
            : canEdit
              ? t('schedules.editTitle', { name: schedule.name })
              : schedule.name}
        </h2>
      </div>
      {!canEdit ? <p className="bh-note">{t('readOnly')}</p> : null}
      <div className="bh-editor-layout">
        <div className="bh-editor-main">
          <section className="bh-card" aria-labelledby={`${headingId}-general`}>
            <h3 id={`${headingId}-general`}>{t('schedules.general')}</h3>
            {canEdit ? (
              <div className="bh-fields">
                <TextField
                  label={t('schedules.nameLabel')}
                  description={t('schedules.nameHint')}
                  value={draft.name}
                  maxLength={NAME_MAX}
                  isRequired
                  isInvalid={!!nameError}
                  errorMessage={nameError}
                  onChange={(name) => change({ name })}
                />
                <Select
                  label={t('schedules.timezone')}
                  description={t('schedules.timezoneHint')}
                  options={zones}
                  selectedKey={draft.timezone}
                  onSelectionChange={(key) => change({ timezone: String(key) })}
                />
                <Select
                  label={t('schedules.closureSet')}
                  description={t('schedules.closureSetHint')}
                  options={closureSets}
                  selectedKey={draft.closureSetId ?? NONE}
                  onSelectionChange={(key) =>
                    change({ closureSetId: key === NONE ? null : String(key) })
                  }
                />
                <div className="bh-switch">
                  <Switch
                    isSelected={draft.active}
                    isDisabled={activeLocked}
                    onChange={(active) => change({ active })}
                  >
                    {t('schedules.active')}
                  </Switch>
                  <p className="bh-muted">
                    {activeLocked || failure?.key === 'STATUS_IN_USE'
                      ? t('schedules.activeLocked')
                      : t('schedules.activeHint')}
                  </p>
                </div>
              </div>
            ) : (
              // nothing to change here: show the values as plain read-only fields that Tab still reaches
              <div className="bh-fields">
                <TextField label={t('schedules.nameLabel')} value={draft.name} isReadOnly />
                <TextField label={t('schedules.timezone')} value={draft.timezone} isReadOnly />
                <TextField
                  label={t('schedules.closureSet')}
                  value={
                    closureSets.find((set) => set.id === (draft.closureSetId ?? NONE))?.label ?? ''
                  }
                  isReadOnly
                />
                <TextField
                  label={t('schedules.status')}
                  value={t(draft.active ? 'schedules.statusACTIVE' : 'schedules.statusDRAFT')}
                  isReadOnly
                />
              </div>
            )}
          </section>

          <section className="bh-card" aria-labelledby={`${headingId}-weekly`}>
            <h3 id={`${headingId}-weekly`}>{t('schedules.weekly')}</h3>
            <p className="bh-muted">{t('schedules.weeklyHint')}</p>
            {canEdit && windowsFull ? (
              <p className="bh-muted">
                {t('schedules.windowLimit', { limit: data.limits.windowsPerSchedule })}
              </p>
            ) : null}
            <ul className="bh-week">
              {DAY_ORDER.map((day) => {
                const windows = draft.days[day] ?? [];
                const dayName = tx(`days.${day}`);
                return (
                  <li key={day} className="bh-day">
                    <span className="bh-day-name">{dayName}</span>
                    <div className="bh-day-body">
                      <div className="bh-day-windows">
                        {windows.length === 0 ? (
                          <span className="bh-muted bh-day-closed">{t('schedules.dayClosed')}</span>
                        ) : null}
                        {windows.map((window, index) => {
                          const problem = attempted ? problems.windows[window.key] : undefined;
                          const errorId = `bh-window-error-${window.key}`;
                          const update = (patch: Partial<WindowDraft>) =>
                            setDay(
                              day,
                              windows.map((item) =>
                                item.key === window.key ? { ...item, ...patch } : item,
                              ),
                            );
                          return (
                            <div key={window.key} className="bh-window">
                              <div className="bh-window-times">
                                <TextField
                                  id={`bh-open-${window.key}`}
                                  type="time"
                                  aria-label={t('schedules.windowOpenOf', {
                                    day: dayName,
                                    index: index + 1,
                                  })}
                                  value={window.open}
                                  isReadOnly={!canEdit}
                                  isInvalid={!!problem}
                                  aria-describedby={problem ? errorId : undefined}
                                  onChange={(open) => update({ open })}
                                />
                                <span aria-hidden="true">–</span>
                                <TextField
                                  type="time"
                                  aria-label={t('schedules.windowCloseOf', {
                                    day: dayName,
                                    index: index + 1,
                                  })}
                                  value={window.close}
                                  isReadOnly={!canEdit}
                                  isInvalid={!!problem}
                                  aria-describedby={problem ? errorId : undefined}
                                  onChange={(close) => update({ close })}
                                />
                                {canEdit ? (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    aria-label={t('schedules.removeWindowOf', {
                                      day: dayName,
                                      index: index + 1,
                                    })}
                                    onPress={() => {
                                      setDay(
                                        day,
                                        windows.filter((item) => item.key !== window.key),
                                      );
                                      // the button that was pressed is gone: stay on this day
                                      focusLater(() => document.getElementById(`bh-add-${day}`));
                                    }}
                                  >
                                    {t('schedules.removeWindow')}
                                  </Button>
                                ) : null}
                              </div>
                              {problem ? (
                                <p id={errorId} className="bh-error">
                                  {t(`schedules.problems.${problem}`)}
                                </p>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                      {canEdit ? (
                        <div className="bh-day-actions">
                          <Button
                            id={`bh-add-${day}`}
                            size="sm"
                            aria-label={t('schedules.addWindowOf', { day: dayName })}
                            isDisabled={windowsFull}
                            onPress={() => addWindow(day)}
                          >
                            {t('schedules.addWindow')}
                          </Button>
                          {windows.length > 0 ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={t('schedules.copyToOpenDaysOf', { day: dayName })}
                              onPress={() => {
                                setDraft((current) => applyToOpenDays(current, day));
                                setFailure(undefined);
                              }}
                            >
                              {t('schedules.copyToOpenDays')}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>

        <aside className="bh-editor-side">
          <section className="bh-card" aria-labelledby={`${headingId}-summary`}>
            <h3 id={`${headingId}-summary`}>{t('schedules.summary')}</h3>
            <ul className="bh-lines">
              {summary.length ? (
                summary.map((line) => <li key={line}>{line}</li>)
              ) : (
                <li className="bh-muted">{t('schedules.never')}</li>
              )}
            </ul>
            <p className="bh-muted">{draft.timezone}</p>
            {saved ? (
              <div className="bh-saved-state">
                <p className="bh-muted">{t('schedules.savedState')}</p>
                <p>
                  <strong>{saved.state}</strong> · {saved.detail}
                </p>
              </div>
            ) : null}
            {schedule ? (
              <div>
                <p className="bh-muted">{t('schedules.usedByTitle')}</p>
                {schedule.usedBy.length ? (
                  <ul className="bh-lines">
                    {schedule.usedBy.map((user) => (
                      <li key={user.id}>{userName(user, tx)}</li>
                    ))}
                  </ul>
                ) : (
                  <p>{t('schedules.notUsed')}</p>
                )}
              </div>
            ) : null}
            {message ? (
              <p ref={alertRef} tabIndex={-1} role="alert" className="bh-error">
                {message}
              </p>
            ) : null}
            <div className="bh-actions">
              {stale ? (
                <Button variant="primary" onPress={() => onClose(true)}>
                  {t('loadLatest')}
                </Button>
              ) : canEdit ? (
                <Button variant="primary" isDisabled={saving} onPress={save}>
                  {saving ? t('saving') : t('save')}
                </Button>
              ) : null}
              <Button variant={canEdit ? 'ghost' : 'secondary'} onPress={leave}>
                {canEdit ? t('cancel') : t('back')}
              </Button>
            </div>
            {canEdit && schedule ? (
              <div className="bh-danger">
                <Button variant="danger" isDisabled={saving} onPress={() => onDelete(schedule)}>
                  {t('delete')}
                </Button>
              </div>
            ) : null}
          </section>
        </aside>
      </div>
    </section>
  );
}
