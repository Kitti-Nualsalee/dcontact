/**
 * #1080 the Agent's time off, under their shifts in the "Shifts" tab: ask for a day, days or part of a day,
 * see what was decided and by whom, and take back a request that is still pending or approved.
 *
 * The form opens in place (no modal over a call in progress, docs/ui-principles.md item 4). Only an Agent or
 * Supervisor may ask; the API answers FORBIDDEN otherwise and the form says so.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, Checkbox, Select, StatusChip, TextField, toastQueue } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import type { ShiftApi, TimeOffRequest, TimeOffType } from './shift-api.js';
import {
  canCancel,
  orderRequests,
  timeOffErrorKey,
  timeOffInput,
  type TimeOffErrorKey,
  type TimeOffForm,
} from './time-off-model.js';

interface Props {
  api: ShiftApi;
  locale: string;
  /** after a change the shifts are read again: an approval can mark a shift as on time off */
  onChanged(): void;
}

const TOAST_MS = 5000;
const BUILT_IN = ['ANNUAL', 'SICK', 'PERSONAL', 'UNPAID'] as const;

const STATUS_TONE = {
  PENDING: 'attention',
  APPROVED: 'success',
  REJECTED: 'critical',
  CANCELLED: 'neutral',
} as const;

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const emptyForm = (): TimeOffForm => ({
  typeCode: 'ANNUAL',
  startDate: today(),
  endDate: today(),
  partOfDay: false,
  startLocal: '09:00',
  endLocal: '12:00',
  note: '',
});

export function TimeOffPanel({ api, locale, onChanged }: Props) {
  const { t } = useTranslation('workspace');
  const headingId = useId();
  const section = useRef<HTMLElement>(null);
  const focusAsk = () =>
    requestAnimationFrame(() =>
      section.current?.querySelector<HTMLElement>('[data-time-off-ask]')?.focus(),
    );
  const [types, setTypes] = useState<TimeOffType[]>([]);
  const [items, setItems] = useState<TimeOffRequest[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<TimeOffForm>(emptyForm);
  const [error, setError] = useState<{ key: TimeOffErrorKey | 'form'; field?: string }>();
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [typeList, mine] = await Promise.all([api.timeOffTypes(), api.myTimeOff()]);
      setTypes(typeList.items);
      setItems(mine.items);
      setStatus('ready');
    } catch {
      setStatus('failed');
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);

  const builtInName = (type: TimeOffType) =>
    type.builtIn && BUILT_IN.includes(type.code as (typeof BUILT_IN)[number])
      ? t(`timeOff.types.${type.code as (typeof BUILT_IN)[number]}`)
      : undefined;
  const typeName = (code: string) => {
    const type = types.find((item) => item.code === code);
    return type ? (builtInName(type) ?? type.name) : code;
  };
  const day = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  const when = (item: TimeOffRequest) =>
    item.startLocal && item.endLocal
      ? t('timeOff.whenPart', {
          day: day(item.startDate),
          from: item.startLocal,
          to: item.endLocal,
        })
      : item.startDate === item.endDate
        ? day(item.startDate)
        : t('timeOff.whenRange', { from: day(item.startDate), to: day(item.endDate) });
  const fieldError = (field: string) =>
    error && error.field === field
      ? error.key === 'form'
        ? t('timeOff.error.invalid')
        : t(`timeOff.error.${error.key}`)
      : undefined;

  const submit = async () => {
    const checked = timeOffInput(form);
    if ('problem' in checked) {
      setError({ key: 'form', field: checked.problem === 'type' ? 'typeCode' : checked.problem });
      return;
    }
    setError(undefined);
    setBusy('form');
    try {
      await api.requestTimeOff(checked.input);
      toastQueue.add({ title: t('timeOff.sent'), tone: 'success' }, { timeout: TOAST_MS });
      setFormOpen(false);
      setForm(emptyForm());
      await load();
      onChanged();
      focusAsk();
    } catch (failure) {
      setError(timeOffErrorKey(failure));
    } finally {
      setBusy(null);
    }
  };

  // cancelling cannot be undone (a new request waits for a new decision): confirm in place, no modal over a call
  const [confirming, setConfirming] = useState<string | null>(null);
  const focusHeading = () =>
    requestAnimationFrame(() => section.current?.querySelector<HTMLElement>('h3')?.focus());
  const cancel = async (item: TimeOffRequest) => {
    setConfirming(null);
    setBusy(item.id);
    try {
      await api.cancelTimeOff(item.id, item.version);
      toastQueue.add({ title: t('timeOff.cancelled'), tone: 'success' }, { timeout: TOAST_MS });
      onChanged();
    } catch (failure) {
      const { key } = timeOffErrorKey(failure);
      toastQueue.add({ title: t(`timeOff.error.${key}`), tone: 'critical' }, { timeout: TOAST_MS });
    } finally {
      setBusy(null);
      await load();
      // the row's buttons are gone: keep focus in the section
      focusHeading();
    }
  };

  const banner =
    error && error.key !== 'form' && !error.field ? t(`timeOff.error.${error.key}`) : undefined;
  const ordered = orderRequests(items);

  return (
    <section ref={section} className="aw-time-off" aria-labelledby={headingId}>
      <div className="aw-time-off-head">
        <h3 id={headingId} className="aw-shift-week-title" tabIndex={-1}>
          {t('timeOff.title')}
        </h3>
        {!formOpen ? (
          <Button
            data-time-off-ask
            size="sm"
            variant="secondary"
            isDisabled={status !== 'ready'}
            onPress={() => {
              setError(undefined);
              setFormOpen(true);
              // the button goes away with the form open: start at the form's first field
              requestAnimationFrame(() =>
                section.current
                  ?.querySelector<HTMLElement>('.aw-time-off-form button, .aw-time-off-form input')
                  ?.focus(),
              );
            }}
          >
            {t('timeOff.ask')}
          </Button>
        ) : null}
      </div>

      {formOpen ? (
        <form
          className="aw-time-off-form"
          // our own messages say what is wrong; a field marked invalid must not block the next try natively
          noValidate
          aria-label={t('timeOff.formLabel')}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Select
            label={t('timeOff.type')}
            options={types
              .filter((type) => type.isActive)
              .map((type) => ({
                id: type.code,
                label: builtInName(type) ?? type.name,
              }))}
            selectedKey={form.typeCode}
            isInvalid={!!fieldError('typeCode')}
            errorMessage={fieldError('typeCode')}
            onSelectionChange={(key) => setForm({ ...form, typeCode: String(key) })}
          />
          <Checkbox
            isSelected={form.partOfDay}
            onChange={(partOfDay) => setForm({ ...form, partOfDay })}
          >
            {t('timeOff.partOfDay')}
          </Checkbox>
          <div className="aw-time-off-row">
            <TextField
              label={form.partOfDay ? t('timeOff.date') : t('timeOff.from')}
              type="date"
              value={form.startDate}
              isInvalid={!!fieldError('startDate')}
              errorMessage={fieldError('startDate')}
              onChange={(startDate) =>
                setForm({
                  ...form,
                  startDate,
                  endDate: form.endDate < startDate ? startDate : form.endDate,
                })
              }
            />
            {form.partOfDay ? null : (
              <TextField
                label={t('timeOff.to')}
                type="date"
                value={form.endDate}
                isInvalid={!!fieldError('endDate')}
                errorMessage={fieldError('endDate')}
                onChange={(endDate) => setForm({ ...form, endDate })}
              />
            )}
          </div>
          {form.partOfDay ? (
            <div className="aw-time-off-row">
              <TextField
                label={t('timeOff.startTime')}
                type="time"
                value={form.startLocal}
                isInvalid={!!fieldError('startLocal')}
                errorMessage={fieldError('startLocal')}
                onChange={(startLocal) => setForm({ ...form, startLocal })}
              />
              <TextField
                label={t('timeOff.endTime')}
                type="time"
                value={form.endLocal}
                isInvalid={!!fieldError('endLocal')}
                errorMessage={fieldError('endLocal')}
                onChange={(endLocal) => setForm({ ...form, endLocal })}
              />
            </div>
          ) : null}
          <TextField
            label={t('timeOff.note')}
            value={form.note}
            maxLength={500}
            onChange={(note) => setForm({ ...form, note })}
          />
          {banner ? (
            <p role="alert" className="aw-time-off-error">
              {banner}
            </p>
          ) : null}
          <div className="aw-time-off-actions">
            <Button
              size="sm"
              variant="ghost"
              isDisabled={busy === 'form'}
              onPress={() => {
                setFormOpen(false);
                setError(undefined);
                focusAsk();
              }}
            >
              {t('timeOff.close')}
            </Button>
            <Button size="sm" variant="primary" type="submit" isDisabled={busy === 'form'}>
              {t('timeOff.send')}
            </Button>
          </div>
        </form>
      ) : null}

      {status === 'failed' ? (
        <div className="aw-shift-stale" role="status">
          <span>{t('timeOff.loadFailed')}</span>
          <Button size="sm" variant="secondary" onPress={() => void load()}>
            {t('shifts.retry')}
          </Button>
        </div>
      ) : null}
      {status === 'ready' && ordered.length === 0 ? (
        <p className="aw-copy aw-shift-zone">{t('timeOff.empty')}</p>
      ) : null}
      {ordered.length ? (
        <ul className="aw-v3-items aw-shift-items" aria-label={t('timeOff.listLabel')}>
          {ordered.map((item) => (
            <li key={item.id} className="aw-v3-item aw-shift-item">
              <div className="aw-work-row">
                <strong>{when(item)}</strong>
                <StatusChip status={STATUS_TONE[item.status]}>
                  {t(`timeOff.status.${item.status}`)}
                </StatusChip>
              </div>
              <span className="aw-work-meta">{typeName(item.typeCode)}</span>
              {item.decidedByName ? (
                <span className="aw-work-meta">
                  {t('timeOff.decidedBy', { name: item.decidedByName })}
                </span>
              ) : null}
              {item.decisionNote ? <span className="aw-work-meta">{item.decisionNote}</span> : null}
              {canCancel(item) && confirming === item.id ? (
                <div
                  className="aw-time-off-actions aw-time-off-confirm"
                  role="group"
                  aria-label={t('timeOff.confirmLabel', { when: when(item) })}
                >
                  <span className="aw-work-meta">{t('timeOff.confirmText')}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-time-off-keep={item.id}
                    onPress={() => {
                      setConfirming(null);
                      requestAnimationFrame(() =>
                        section.current
                          ?.querySelector<HTMLElement>(`[data-time-off-cancel="${item.id}"]`)
                          ?.focus(),
                      );
                    }}
                  >
                    {t('timeOff.keep')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    isDisabled={busy === item.id}
                    onPress={() => void cancel(item)}
                  >
                    {t('timeOff.confirmCancel')}
                  </Button>
                </div>
              ) : canCancel(item) ? (
                <div>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-time-off-cancel={item.id}
                    isDisabled={busy === item.id}
                    aria-label={t('timeOff.cancelLabel', { when: when(item) })}
                    onPress={() => {
                      setConfirming(item.id);
                      requestAnimationFrame(() =>
                        section.current
                          ?.querySelector<HTMLElement>(`[data-time-off-keep="${item.id}"]`)
                          ?.focus(),
                      );
                    }}
                  >
                    {t('timeOff.cancel')}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
