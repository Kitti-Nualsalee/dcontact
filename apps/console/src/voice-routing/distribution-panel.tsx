import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select, TextField } from '@d-contact/ui-react';
import { CatalogApiError, type CatalogItem, type QueueDistribution } from './api.js';
import { allPages, type ConfigApi } from './config-api.js';

/** The ranges the server accepts (apps/api/src/voice-queue-distribution.ts). */
const RANGES = {
  offerTimeoutSec: [10, 60],
  noAnswerRestSec: [0, 600],
  maxWaitSec: [15, 180],
  priority: [0, 10],
  slaThresholdSec: [5, 300],
  slaTargetPct: [1, 100],
} as const;
type NumberField = keyof typeof RANGES;
const NUMBER_FIELDS = Object.keys(RANGES) as NumberField[];
const STRATEGIES = [
  'LONGEST_AVAILABLE_IDLE',
  'LONGEST_SINCE_LAST_INTERACTION',
  'ROUND_ROBIN',
] as const;

type Draft = Omit<QueueDistribution, NumberField> & Record<NumberField, string>;
type Field = NumberField | 'overflowQueueId' | 'reason';
type Problem = 'range' | 'shorterThanOffer' | 'required' | 'reason';
type Command = Parameters<ConfigApi['queue']>[1];

const draftOf = (distribution: QueueDistribution): Draft => ({
  ...distribution,
  ...(Object.fromEntries(
    NUMBER_FIELDS.map((field) => [field, String(distribution[field])]),
  ) as Record<NumberField, string>),
});

const valueOf = (draft: Draft): QueueDistribution => ({
  ...draft,
  ...(Object.fromEntries(NUMBER_FIELDS.map((field) => [field, Number(draft[field])])) as Record<
    NumberField,
    number
  >),
  overflowQueueId: draft.limitAction === 'OVERFLOW_QUEUE' ? draft.overflowQueueId : null,
});

const same = (left: QueueDistribution, right: QueueDistribution) =>
  (Object.keys(left) as (keyof QueueDistribution)[]).every((key) => left[key] === right[key]);

function problemsOf(draft: Draft, reason: string): Partial<Record<Field, Problem>> {
  const problems: Partial<Record<Field, Problem>> = {};
  for (const field of NUMBER_FIELDS) {
    const [least, most] = RANGES[field];
    const value = Number(draft[field]);
    if (!/^\d{1,4}$/.test(draft[field].trim()) || value < least || value > most)
      problems[field] = 'range';
  }
  if (
    !problems.maxWaitSec &&
    !problems.offerTimeoutSec &&
    Number(draft.maxWaitSec) < Number(draft.offerTimeoutSec)
  )
    problems.maxWaitSec = 'shorterThanOffer';
  if (draft.limitAction === 'OVERFLOW_QUEUE' && !draft.overflowQueueId)
    problems.overflowQueueId = 'required';
  const text = reason.trim();
  if (!text || Array.from(text).length > 500 || /[\p{Cc}\p{Cf}]/u.test(text))
    problems.reason = 'reason';
  return problems;
}

/** What a failed save means: the server refused it, or nobody knows whether it was saved. */
const refused = (error: unknown) =>
  error instanceof CatalogApiError &&
  error.code !== 'COMMAND_PAYLOAD_MISMATCH' &&
  ((error.status >= 400 && error.status < 500 && error.status !== 408) ||
    ['RESOURCE_POLICY_NOT_READY', 'CAPABILITY_NOT_READY'].includes(error.code));

/** AM2.1: how one managed queue offers its calls to Agents and how long its callers wait. */
export function DistributionPanel({
  api,
  queue,
  distribution,
  onSaved,
}: {
  api: ConfigApi;
  queue: CatalogItem;
  distribution: QueueDistribution;
  onSaved(queue: CatalogItem): void;
}) {
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as (key: string, options?: Record<string, unknown>) => string;
  const headingId = useId();
  const [draft, setDraft] = useState(() => draftOf(distribution));
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [canWrite, setCanWrite] = useState<boolean>();
  const [queues, setQueues] = useState<CatalogItem[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unknown, setUnknown] = useState<Command>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const alive = useRef(true);
  const form = useRef<HTMLElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);

  // values saved elsewhere replace the form; a save of another tab leaves them, and so the draft, alone
  const base = useRef(distribution);
  useEffect(() => {
    if (same(base.current, distribution)) return;
    base.current = distribution;
    setDraft(draftOf(distribution));
  }, [distribution]);

  const load = () => {
    setLoadFailed(false);
    Promise.all([api.capabilities(), allPages((cursor) => api.catalog('queues', cursor))]).then(
      ([capabilities, items]) => {
        if (!alive.current) return;
        setCanWrite(capabilities.canWrite && capabilities.configuration.ready);
        setQueues(items);
      },
      () => {
        if (alive.current) setLoadFailed(true);
      },
    );
  };
  useEffect(() => {
    alive.current = true;
    load();
    return () => {
      alive.current = false;
    };
  }, [api]);

  const change = (next: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...next }));
    setSaved(false);
    setError(undefined);
  };
  const problems = problemsOf(draft, reason);
  const dirty =
    NUMBER_FIELDS.some((field) => draft[field].trim() !== String(distribution[field])) ||
    !same({ ...valueOf(draft) }, distribution);
  const locked = !canWrite || saving || !!unknown;

  function send(command: NonNullable<Command>) {
    setSaving(true);
    setError(undefined);
    setSaved(false);
    api
      .queue(queue.id, command)
      .then(
        (result) => {
          if (!alive.current) return;
          setUnknown(undefined);
          setReason('');
          setAttempted(false);
          setSaved(true);
          onSaved(result);
        },
        (failure: unknown) => {
          if (!alive.current) return;
          setUnknown(refused(failure) ? undefined : command);
          setError(failure instanceof CatalogApiError ? failure.code : 'FAILED');
          window.requestAnimationFrame(() => alert.current?.focus());
        },
      )
      .finally(() => {
        if (alive.current) setSaving(false);
      });
  }

  function save() {
    setAttempted(true);
    if (Object.keys(problems).length) {
      window.requestAnimationFrame(() =>
        form.current
          ?.querySelector<HTMLElement>('[data-invalid] input, [data-invalid] button')
          ?.focus(),
      );
      return;
    }
    send({
      commandId: crypto.randomUUID(),
      expectedRevision: queue.configRevision!,
      reasonCode: 'ADMIN_CONFIGURATION',
      reason: reason.trim(),
      distribution: valueOf(draft),
    });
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
  const number = (field: NumberField) => (
    <TextField
      label={t(`distribution.${field}.label`)}
      description={t(`distribution.${field}.hint`, {
        least: RANGES[field][0],
        most: RANGES[field][1],
      })}
      value={draft[field]}
      onChange={(value) => change({ [field]: value })}
      inputMode="numeric"
      isDisabled={locked}
      {...shown(field)}
    />
  );
  const backups = (queues ?? []).filter(
    (item) => item.id !== queue.id && !item.legacy && item.voiceConfigVersion === 1,
  );
  const backup = backups.find((item) => item.id === draft.overflowQueueId);
  const backupOptions = backups.map((item) => ({
    id: item.id,
    label: item.isActive ? item.name : t('distribution.backupInactive', { name: item.name }),
  }));
  if (draft.overflowQueueId && queues && !backup)
    backupOptions.push({ id: draft.overflowQueueId, label: t('distribution.backupHidden') });

  return (
    <section ref={form} className="vr-distribution" aria-labelledby={headingId} aria-busy={saving}>
      <h3 id={headingId}>{t('distribution.title')}</h3>
      <p className="vr-hint">{t('distribution.scope')}</p>
      {canWrite === false ? <p className="vr-hint">{t('distribution.readOnly')}</p> : null}
      {loadFailed ? (
        <div role="alert" className="vr-alert">
          <p>{t('errors.FAILED')}</p>
          <Button onPress={load}>{t('retry')}</Button>
        </div>
      ) : null}

      <fieldset className="vr-group">
        <legend>{t('distribution.offerGroup')}</legend>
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
        {number('offerTimeoutSec')}
        {number('noAnswerRestSec')}
        {number('priority')}
      </fieldset>

      <fieldset className="vr-group">
        <legend>{t('distribution.waitGroup')}</legend>
        {number('maxWaitSec')}
        <Select
          label={t('distribution.limitAction.label')}
          selectedKey={draft.limitAction}
          onSelectionChange={(key) =>
            change({ limitAction: key === 'OVERFLOW_QUEUE' ? 'OVERFLOW_QUEUE' : 'HANGUP' })
          }
          isDisabled={locked}
          options={(['HANGUP', 'OVERFLOW_QUEUE'] as const).map((action) => ({
            id: action,
            label: t(`distribution.limitAction.${action}`),
          }))}
        />
        {draft.limitAction === 'OVERFLOW_QUEUE' ? (
          <Select
            label={t('distribution.overflowQueueId.label')}
            description={
              backup && !backup.isActive
                ? t('distribution.overflowQueueId.inactive')
                : backup?.distribution
                  ? t('distribution.overflowQueueId.hint', {
                      seconds: backup.distribution.maxWaitSec,
                    })
                  : undefined
            }
            selectedKey={draft.overflowQueueId}
            onSelectionChange={(key) =>
              change({ overflowQueueId: key === null ? null : String(key) })
            }
            placeholder={t(
              queues && !backupOptions.length
                ? 'distribution.overflowQueueId.none'
                : 'distribution.overflowQueueId.choose',
            )}
            isDisabled={locked || !backupOptions.length}
            options={backupOptions}
            {...shown('overflowQueueId')}
          />
        ) : null}
      </fieldset>

      <fieldset className="vr-group">
        <legend>{t('distribution.serviceGroup')}</legend>
        {number('slaThresholdSec')}
        {number('slaTargetPct')}
      </fieldset>

      {canWrite ? (
        <div className="vr-save">
          <TextField
            label={t('config.reason')}
            value={reason}
            onChange={(value) => {
              setReason(value);
              setSaved(false);
            }}
            isDisabled={locked}
            {...shown('reason')}
          />
          <Button variant="primary" onPress={save} isDisabled={locked || !dirty}>
            {t('distribution.save')}
          </Button>
        </div>
      ) : null}
      {error ? (
        <p ref={alert} role="alert" tabIndex={-1} className="vr-error">
          {unknown
            ? t('distribution.unknown')
            : t(`distribution.errors.${error}`, {
                defaultValue: t(`errors.${error}`, { defaultValue: t('errors.FAILED') }),
              })}
        </p>
      ) : null}
      {/* the server runs a command id once, so sending it again only finds out or finishes the save */}
      {unknown ? (
        <Button onPress={() => send(unknown)} isDisabled={saving}>
          {t('distribution.sendAgain')}
        </Button>
      ) : null}
      <p role="status" className="vr-hint">
        {saving ? t('saving') : saved ? t('distribution.saved') : ''}
      </p>
    </section>
  );
}
