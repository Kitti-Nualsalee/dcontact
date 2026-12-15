import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select } from '@d-contact/ui-react';
import type { BusinessHoursList } from '../business-hours/api.js';
import { nowText, useText, weeklyLines } from '../business-hours/common.js';
import { weeklySummary } from '../business-hours/model.js';
import type { QueueHours } from './api.js';
import {
  QueuePanelNotes,
  QueuePanelSave,
  reasonIsValid,
  useQueueCommand,
  type QueuePanelProps,
} from './queue-command.js';
import { useFocusAfterRender } from './use-focus-after-render.js';

const ALWAYS = '__always__';
/** a longer name may be cut off in the closed select, so it is also written out */
const LONG_NAME = 32;

/** What the server stores: without a schedule, or without another queue, the rest has no meaning. */
const valueOf = (draft: QueueHours): QueueHours => {
  const moves = !!draft.businessHoursId && draft.closedAction === 'OVERFLOW_QUEUE';
  return {
    businessHoursId: draft.businessHoursId,
    closedAction: moves ? 'OVERFLOW_QUEUE' : 'HANGUP',
    closedQueueId: moves ? draft.closedQueueId : null,
  };
};
const same = (left: QueueHours, right: QueueHours) =>
  left.businessHoursId === right.businessHoursId &&
  left.closedAction === right.closedAction &&
  left.closedQueueId === right.closedQueueId;

/** AM2.3: when one managed queue takes calls and what a call meets that arrives outside those hours. */
export function HoursPanel({
  hours,
  list,
  listStatus,
  reloadSchedules,
  focusOnMount,
  ...panel
}: QueuePanelProps & {
  hours: QueueHours;
  list: BusinessHoursList;
  /** of the last read of `list`; after a failed one `list` is from before it */
  listStatus: 'loading' | 'ready' | 'failed';
  reloadSchedules(): void;
  /** the button that loaded the tab is gone */
  focusOnMount: boolean;
}) {
  const { t } = useTranslation('voiceRouting');
  const { tx, locale } = useText();
  const headingId = useId();
  const [draft, setDraft] = useState(hours);
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const focusLater = useFocusAfterRender();
  const [kept, setKept] = useState(false);
  const form = useRef<HTMLElement>(null);
  const command = useQueueCommand({
    ...panel,
    panel: 'hours',
    onRead(result) {
      // the other Admin may have chosen a schedule that did not exist when the list was read
      reloadSchedules();
      panel.onRead(result);
    },
    onSaved(result, from) {
      setReason('');
      setAttempted(false);
      setKept(false);
      if (result.hours) setDraft(result.hours);
      panel.onSaved(result, from);
    },
  });
  const { queues, saving, locked, readOnly } = command;

  useEffect(() => {
    if (focusOnMount) command.heading.current?.focus();
    // once, when the tab appears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [reloaded, setReloaded] = useState(false);

  // values saved elsewhere replace an untouched form; what the Admin typed stays, with a note that says so
  const base = useRef(hours);
  useEffect(() => {
    const before = base.current;
    if (same(before, hours)) return;
    base.current = hours;
    if (same(valueOf(draft), before) || same(valueOf(draft), hours)) {
      setDraft(hours);
      setKept(false);
    } else setKept(true);
    // runs when other values arrive, with the draft of that moment
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hours]);

  const change = (next: Partial<QueueHours>) => {
    setDraft((current) => ({ ...current, ...next }));
    command.touched();
  };
  const schedule = list.schedules.find((item) => item.id === draft.businessHoursId);
  const unlisted = !!draft.businessHoursId && !schedule;
  // switched off after the list was read: the server takes an active schedule only
  const inactive = !!schedule && schedule.status !== 'ACTIVE';
  const dirty = !same(valueOf(draft), hours);
  const moves = !!draft.businessHoursId && draft.closedAction === 'OVERFLOW_QUEUE';
  const queueMissing = moves && !draft.closedQueueId;

  function save() {
    setAttempted(true);
    if (inactive || queueMissing || !reasonIsValid(reason)) {
      focusLater(() =>
        form.current?.querySelector<HTMLElement>('[data-invalid] input, [data-invalid] button'),
      );
      return;
    }
    command.save(reason, { hours: valueOf(draft) });
  }

  // a queue may follow an active schedule only; the chosen one is always shown, whatever became of it
  const choices = list.schedules
    .filter((item) => item.status === 'ACTIVE' || item.id === draft.businessHoursId)
    .map((item) => ({
      id: item.id,
      label:
        item.status === 'ACTIVE'
          ? item.name
          : t('distribution.backupInactive', { name: item.name }),
    }));
  if (unlisted) choices.push({ id: draft.businessHoursId!, label: t('hours.schedule.unlisted') });
  const lines = schedule ? weeklyLines(weeklySummary(schedule.weekly), tx) : [];
  const current = schedule ? nowText(schedule, new Date(), tx, locale) : undefined;
  const closures = list.closureSets.find((set) => set.id === schedule?.closureSetId);

  const others = (queues ?? []).filter(
    (item) => item.id !== panel.queue.id && !item.legacy && item.voiceConfigVersion === 1,
  );
  const target = others.find((item) => item.id === draft.closedQueueId);
  const options = others.map((item) => ({
    id: item.id,
    label: item.isActive ? item.name : t('distribution.backupInactive', { name: item.name }),
  }));
  if (draft.closedQueueId && queues && !target)
    options.push({ id: draft.closedQueueId, label: t('distribution.backupHidden') });
  const noOther = !!queues && !options.length;
  // Select ties its description to the button only if it is there from the first render
  const loadedKey = queues ? 'loaded' : 'loading';

  const reading = (label: string, value: string) => (
    <dl className="vr-reading vr-readings">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </dl>
  );

  return (
    <section
      ref={form}
      className="vr-distribution"
      aria-labelledby={headingId}
      aria-busy={saving || (!command.access && !command.loadFailed)}
    >
      <h3 ref={command.heading} id={headingId} tabIndex={-1}>
        {t('hours.title')}
      </h3>
      <p className="vr-hint">{t('hours.scope')}</p>
      <QueuePanelNotes
        command={command}
        kept={kept}
        onUseSaved={() => {
          setDraft(hours);
          setKept(false);
        }}
      />

      <fieldset className="vr-group">
        <legend>{t('hours.openGroup')}</legend>
        {readOnly ? (
          reading(
            t('hours.schedule.label'),
            schedule?.name ??
              t(draft.businessHoursId ? 'hours.schedule.unlisted' : 'hours.schedule.always'),
          )
        ) : (
          <Select
            label={t('hours.schedule.label')}
            description={t(choices.length ? 'hours.schedule.hint' : 'hours.schedule.none')}
            selectedKey={draft.businessHoursId ?? ALWAYS}
            onSelectionChange={(key) =>
              change({ businessHoursId: key === null || key === ALWAYS ? null : String(key) })
            }
            isDisabled={locked}
            options={[{ id: ALWAYS, label: t('hours.schedule.always') }, ...choices]}
            {...(attempted && inactive
              ? { isInvalid: true, errorMessage: t('hours.schedule.inactive') }
              : {})}
          />
        )}
        {unlisted ? <p className="vr-warning">{t('hours.schedule.unlistedHint')}</p> : null}
        {inactive ? <p className="vr-warning">{t('hours.schedule.inactive')}</p> : null}
        {schedule && current ? (
          <>
            {!readOnly && schedule.name.length > LONG_NAME
              ? reading(t('hours.schedule.fullName'), schedule.name)
              : null}
            {reading(t('hours.now'), `${current.state} · ${current.detail}`)}
            {lines.length
              ? reading(t('hours.week'), `${lines.join('\n')}\n${schedule.timezone}`)
              : null}
            {reading(t('hours.closures'), closures?.name ?? t('hours.noClosures'))}
            {lines.length ? null : <p className="vr-warning">{t('hours.neverOpen')}</p>}
          </>
        ) : null}
        {readOnly ? null : (
          <div className="vr-reload">
            <Button
              onPress={() => {
                setReloaded(true);
                reloadSchedules();
              }}
              isDisabled={saving}
              isPending={listStatus === 'loading'}
            >
              {t('hours.reload')}
            </Button>
            <p role="status" className="vr-hint">
              {listStatus === 'loading'
                ? t('loading')
                : reloaded && listStatus === 'ready'
                  ? t('hours.reloaded')
                  : ''}
            </p>
            {listStatus === 'failed' ? (
              <p role="alert" className="vr-error">
                {t('hours.loadFailed')}
              </p>
            ) : null}
          </div>
        )}
      </fieldset>

      {draft.businessHoursId ? (
        <fieldset className="vr-group">
          <legend>{t('hours.closedGroup')}</legend>
          {readOnly ? (
            reading(t('hours.closedAction.label'), t(`hours.closedAction.${draft.closedAction}`))
          ) : (
            <Select
              key={loadedKey}
              label={t('hours.closedAction.label')}
              description={t(noOther ? 'hours.closedAction.none' : 'hours.closedAction.hint')}
              selectedKey={draft.closedAction}
              onSelectionChange={(key) =>
                change({ closedAction: key === 'OVERFLOW_QUEUE' ? 'OVERFLOW_QUEUE' : 'HANGUP' })
              }
              isDisabled={locked}
              options={(['HANGUP', 'OVERFLOW_QUEUE'] as const).map((action) => ({
                id: action,
                label: t(`hours.closedAction.${action}`),
                isDisabled: action === 'OVERFLOW_QUEUE' && noOther,
              }))}
            />
          )}
          {!moves ? null : readOnly ? (
            reading(
              t('hours.closedQueue.label'),
              options.find((option) => option.id === draft.closedQueueId)?.label ??
                t('distribution.backupHidden'),
            )
          ) : (
            <Select
              key={`queue-${loadedKey}`}
              label={t('hours.closedQueue.label')}
              description={t('hours.closedQueue.hint')}
              placeholder={t('hours.closedQueue.choose')}
              selectedKey={draft.closedQueueId}
              onSelectionChange={(key) =>
                change({ closedQueueId: key === null ? null : String(key) })
              }
              isDisabled={locked || !options.length}
              options={options}
              {...(attempted && queueMissing
                ? { isInvalid: true, errorMessage: t('hours.closedQueue.required') }
                : {})}
            />
          )}
          {moves && !readOnly && target && target.name.length > LONG_NAME
            ? reading(t('hours.closedQueue.fullName'), target.name)
            : null}
          {moves && target && !target.isActive ? (
            <p className="vr-warning">{t('hours.closedQueue.inactive')}</p>
          ) : moves && target?.hours?.businessHoursId === draft.businessHoursId ? (
            <p className="vr-warning">{t('hours.closedQueue.sameHours')}</p>
          ) : null}
        </fieldset>
      ) : null}

      <QueuePanelSave
        command={command}
        reason={reason}
        onReason={setReason}
        reasonMissing={attempted && !reasonIsValid(reason)}
        dirty={dirty}
        onSave={save}
        saveLabel={t('hours.save')}
        savedLabel={t('hours.saved')}
        hint={t('hours.busy')}
        errors="hours.errors"
      />
    </section>
  );
}
