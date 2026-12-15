import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Select, TextField } from '@d-contact/ui-react';
import type { QueueDistribution } from './api.js';
import {
  QueuePanelNotes,
  QueuePanelSave,
  reasonIsValid,
  useQueueCommand,
  type QueuePanelProps,
} from './queue-command.js';
import { useFocusAfterRender } from './use-focus-after-render.js';

/** The ranges the server accepts (apps/api/src/voice-queue-distribution.ts). */
const RANGES = {
  offerTimeoutSec: [10, 60],
  noAnswerRestSec: [0, 600],
  maxWaitSec: [15, 180],
  priority: [0, 10],
  slaThresholdSec: [5, 300],
  slaTargetPct: [1, 100],
  skillRelaxAfterSec: [0, 170],
  skillRelaxBy: [1, 4],
} as const;
type NumberField = keyof typeof RANGES;
const ALL_NUMBER_FIELDS = Object.keys(RANGES) as NumberField[];
/** an API before AM2.6 does not know the two skill fields, and refuses them */
const fieldsOf = (values: object) => ALL_NUMBER_FIELDS.filter((field) => field in values);
const STRATEGIES = [
  'LONGEST_AVAILABLE_IDLE',
  'LONGEST_SINCE_LAST_INTERACTION',
  'ROUND_ROBIN',
] as const;

type Draft = Omit<QueueDistribution, NumberField> & Record<NumberField, string>;
type Field = NumberField | 'overflowQueueId' | 'reason';
type Problem = 'range' | 'shorterThanOffer' | 'longerThanWait' | 'required' | 'reason';
const draftOf = (distribution: QueueDistribution): Draft => ({
  ...distribution,
  ...(Object.fromEntries(
    fieldsOf(distribution).map((field) => [field, String(distribution[field])]),
  ) as Record<NumberField, string>),
});

/** while skills are never relaxed, the number of levels is turned off and cannot be wrong */
const neverRelaxes = (draft: Draft) =>
  draft.skillRelaxAfterSec?.trim() !== '' && Number(draft.skillRelaxAfterSec) === 0;
const inRange = (field: NumberField, text: string) =>
  /^\d{1,4}$/.test(text.trim()) &&
  Number(text) >= RANGES[field][0] &&
  Number(text) <= RANGES[field][1];

const valueOf = (draft: Draft): QueueDistribution => ({
  ...draft,
  ...(Object.fromEntries(fieldsOf(draft).map((field) => [field, Number(draft[field])])) as Record<
    NumberField,
    number
  >),
  ...('skillRelaxBy' in draft && neverRelaxes(draft) && !inRange('skillRelaxBy', draft.skillRelaxBy)
    ? { skillRelaxBy: 1 }
    : {}),
  overflowQueueId: draft.limitAction === 'OVERFLOW_QUEUE' ? draft.overflowQueueId : null,
});

const same = (left: QueueDistribution, right: QueueDistribution) =>
  // both sides: a newer API may answer with values that were not there before
  (Object.keys({ ...left, ...right }) as (keyof QueueDistribution)[]).every(
    (key) => left[key] === right[key],
  );

function problemsOf(draft: Draft, reason: string): Partial<Record<Field, Problem>> {
  const problems: Partial<Record<Field, Problem>> = {};
  for (const field of fieldsOf(draft)) {
    if (field === 'skillRelaxBy' && neverRelaxes(draft)) continue;
    if (!inRange(field, draft[field])) problems[field] = 'range';
  }
  if (
    !problems.maxWaitSec &&
    !problems.offerTimeoutSec &&
    Number(draft.maxWaitSec) < Number(draft.offerTimeoutSec)
  )
    problems.maxWaitSec = 'shorterThanOffer';
  if (
    !problems.maxWaitSec &&
    !problems.skillRelaxAfterSec &&
    Number(draft.skillRelaxAfterSec) >= Number(draft.maxWaitSec)
  )
    problems.skillRelaxAfterSec = 'longerThanWait';
  if (draft.limitAction === 'OVERFLOW_QUEUE' && !draft.overflowQueueId)
    problems.overflowQueueId = 'required';
  if (!reasonIsValid(reason)) problems.reason = 'reason';
  return problems;
}

/** AM2.1: how one managed queue offers its calls to Agents and how long its callers wait. */
export function DistributionPanel({
  distribution,
  ...panel
}: QueuePanelProps & { distribution: QueueDistribution }) {
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as (key: string, options?: Record<string, unknown>) => string;
  const headingId = useId();
  const [draft, setDraft] = useState(() => draftOf(distribution));
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const focusLater = useFocusAfterRender();
  const [kept, setKept] = useState(false);
  const form = useRef<HTMLElement>(null);
  const command = useQueueCommand({
    ...panel,
    panel: 'distribution',
    onSaved(result, from) {
      setReason('');
      setAttempted(false);
      setKept(false);
      if (result.distribution) setDraft(draftOf(result.distribution));
      panel.onSaved(result, from);
    },
  });
  const { queues, saving, locked, readOnly } = command;

  // values saved elsewhere replace an untouched form; what the Admin typed stays, with a note that says so
  const base = useRef(distribution);
  useEffect(() => {
    const before = base.current;
    if (same(before, distribution)) return;
    base.current = distribution;
    if (same(valueOf(draft), before) || same(valueOf(draft), distribution)) {
      setDraft(draftOf(distribution));
      setKept(false);
    } else setKept(true);
  }, [distribution]);

  const change = (next: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...next }));
    command.touched();
  };
  const problems = problemsOf(draft, reason);
  const dirty =
    fieldsOf(draft).some((field) => draft[field].trim() !== String(distribution[field])) ||
    !same({ ...valueOf(draft) }, distribution);

  function save() {
    setAttempted(true);
    if (Object.keys(problems).length) {
      focusLater(() =>
        form.current?.querySelector<HTMLElement>('[data-invalid] input, [data-invalid] button'),
      );
      return;
    }
    command.save(reason, { distribution: valueOf(draft) });
  }

  const shown = (field: Field) => {
    const problem = attempted ? problems[field] : undefined;
    if (!problem) return {};
    const [least, most] = field in RANGES ? RANGES[field as NumberField] : [0, 0];
    return {
      isInvalid: true,
      errorMessage: t(`distribution.problems.${problem}`, { least, most }),
    };
  };
  const reading = (label: string, value: string) => (
    <dl className="vr-reading">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </dl>
  );
  const number = (field: NumberField, off = false) =>
    readOnly ? (
      reading(
        t(`distribution.${field}.label`),
        field === 'skillRelaxAfterSec' && neverRelaxes(draft)
          ? t('distribution.skillRelaxAfterSec.never')
          : draft[field],
      )
    ) : (
      <TextField
        label={t(`distribution.${field}.label`)}
        description={t(`distribution.${field}.hint`, {
          least: RANGES[field][0],
          most: RANGES[field][1],
        })}
        value={draft[field]}
        onChange={(value) => change({ [field]: value })}
        inputMode="numeric"
        isDisabled={locked || off}
        {...shown(field)}
      />
    );
  const backups = (queues ?? []).filter(
    (item) => item.id !== panel.queue.id && !item.legacy && item.voiceConfigVersion === 1,
  );
  const backup = backups.find((item) => item.id === draft.overflowQueueId);
  const backupOptions = backups.map((item) => ({
    id: item.id,
    label: item.isActive ? item.name : t('distribution.backupInactive', { name: item.name }),
  }));
  if (draft.overflowQueueId && queues && !backup)
    backupOptions.push({ id: draft.overflowQueueId, label: t('distribution.backupHidden') });

  const noBackup = !!queues && !backupOptions.length;
  // Select ties its description to the button only if it is there from the first render
  const loadedKey = queues ? 'loaded' : 'loading';

  return (
    <section
      ref={form}
      className="vr-distribution"
      aria-labelledby={headingId}
      aria-busy={saving || (!command.access && !command.loadFailed)}
    >
      <h3 ref={command.heading} id={headingId} tabIndex={-1}>
        {t('distribution.title')}
      </h3>
      <p className="vr-hint">{t('distribution.scope')}</p>
      <QueuePanelNotes
        command={command}
        kept={kept}
        onUseSaved={() => {
          setDraft(draftOf(distribution));
          setKept(false);
        }}
      />

      <fieldset className="vr-group">
        <legend>{t('distribution.offerGroup')}</legend>
        {readOnly ? (
          reading(
            t('distribution.routingStrategy.label'),
            t(`distribution.routingStrategy.${draft.routingStrategy}.name`),
          )
        ) : (
          <Select
            label={t('distribution.routingStrategy.label')}
            description={t(`distribution.routingStrategy.${draft.routingStrategy}.hint`)}
            selectedKey={draft.routingStrategy}
            onSelectionChange={(key) => {
              const routingStrategy = STRATEGIES.find((strategy) => strategy === key);
              if (routingStrategy) change({ routingStrategy });
            }}
            isDisabled={locked}
            options={STRATEGIES.map((strategy) => ({
              id: strategy,
              label: t(`distribution.routingStrategy.${strategy}.name`),
            }))}
          />
        )}
        {number('offerTimeoutSec')}
        {number('noAnswerRestSec')}
        {number('priority')}
      </fieldset>

      <fieldset className="vr-group">
        <legend>{t('distribution.waitGroup')}</legend>
        {number('maxWaitSec')}
        {readOnly ? (
          reading(
            t('distribution.limitAction.label'),
            t(`distribution.limitAction.${draft.limitAction}`),
          )
        ) : (
          <Select
            key={loadedKey}
            label={t('distribution.limitAction.label')}
            description={noBackup ? t('distribution.overflowQueueId.none') : undefined}
            selectedKey={draft.limitAction}
            onSelectionChange={(key) =>
              change({ limitAction: key === 'OVERFLOW_QUEUE' ? 'OVERFLOW_QUEUE' : 'HANGUP' })
            }
            isDisabled={locked}
            options={(['HANGUP', 'OVERFLOW_QUEUE'] as const).map((action) => ({
              id: action,
              label: t(`distribution.limitAction.${action}`),
              isDisabled: action === 'OVERFLOW_QUEUE' && noBackup,
            }))}
          />
        )}
        {draft.limitAction !== 'OVERFLOW_QUEUE' ? null : readOnly ? (
          reading(
            t('distribution.overflowQueueId.label'),
            backupOptions.find((option) => option.id === draft.overflowQueueId)?.label ??
              t('distribution.backupHidden'),
          )
        ) : (
          <Select
            key={loadedKey}
            label={t('distribution.overflowQueueId.label')}
            description={
              backup?.isActive && backup.distribution
                ? t('distribution.overflowQueueId.hint', {
                    seconds: backup.distribution.maxWaitSec,
                  })
                : t('distribution.overflowQueueId.once')
            }
            selectedKey={draft.overflowQueueId}
            onSelectionChange={(key) =>
              change({ overflowQueueId: key === null ? null : String(key) })
            }
            placeholder={t('distribution.overflowQueueId.choose')}
            isDisabled={locked || !backupOptions.length}
            options={backupOptions}
            {...shown('overflowQueueId')}
          />
        )}
        {draft.limitAction === 'OVERFLOW_QUEUE' && backup && !backup.isActive ? (
          <p className="vr-warning">{t('distribution.overflowQueueId.inactive')}</p>
        ) : null}
      </fieldset>

      {distribution.skillRelaxAfterSec === undefined ? null : (
        <fieldset className="vr-group">
          <legend>{t('distribution.skillGroup')}</legend>
          {number('skillRelaxAfterSec')}
          {/* always there, so the page does not jump while the wait is typed */}
          {readOnly && neverRelaxes(draft) ? null : number('skillRelaxBy', neverRelaxes(draft))}
        </fieldset>
      )}

      <fieldset className="vr-group">
        <legend>{t('distribution.serviceGroup')}</legend>
        {number('slaThresholdSec')}
        {number('slaTargetPct')}
      </fieldset>

      <QueuePanelSave
        command={command}
        reason={reason}
        onReason={setReason}
        reasonMissing={attempted && !!problems.reason}
        dirty={dirty}
        onSave={save}
        saveLabel={t('distribution.save')}
        savedLabel={t('distribution.saved')}
      />
    </section>
  );
}
