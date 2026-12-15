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
type Command = NonNullable<Parameters<ConfigApi['queue']>[1]>;

function storedCommand(key: string): string | undefined {
  try {
    const id = sessionStorage.getItem(key);
    return id && /^[0-9a-f-]{36}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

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
  identityKey,
  queue,
  distribution,
  onSaved,
  onRead,
}: {
  api: ConfigApi;
  identityKey: string;
  queue: CatalogItem;
  distribution: QueueDistribution;
  /** saved here, on top of the revision `from` */
  onSaved(queue: CatalogItem, from: number): void;
  /** read again, because someone else changed the queue */
  onRead(queue: CatalogItem): void;
}) {
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as (key: string, options?: Record<string, unknown>) => string;
  const headingId = useId();
  const [draft, setDraft] = useState(() => draftOf(distribution));
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [access, setAccess] = useState<'edit' | 'read' | 'notReady'>();
  const [queues, setQueues] = useState<CatalogItem[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // only the id is kept in the browser: enough to ask the server what became of the command after a reload
  const storageKey = `dc:voice-config:${identityKey}:distribution:${queue.id}`;
  const [unknown, setUnknown] = useState(() => storedCommand(storageKey));
  const [error, setError] = useState<string>();
  const [kept, setKept] = useState(false);
  const [saved, setSaved] = useState(false);
  const alive = useRef(true);
  const form = useRef<HTMLElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);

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

  function remember(commandId: string | undefined) {
    setUnknown(commandId);
    try {
      if (commandId) sessionStorage.setItem(storageKey, commandId);
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* storage disabled: the id stays in the page's memory */
    }
  }

  const load = () => {
    setLoadFailed(false);
    Promise.all([api.capabilities(), allPages((cursor) => api.catalog('queues', cursor))]).then(
      ([capabilities, items]) => {
        if (!alive.current) return;
        setAccess(
          !capabilities.canWrite ? 'read' : capabilities.configuration.ready ? 'edit' : 'notReady',
        );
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
    if (error !== 'REVISION_CONFLICT') setError(undefined);
    setSaved(false);
  };
  const problems = problemsOf(draft, reason);
  const dirty =
    NUMBER_FIELDS.some((field) => draft[field].trim() !== String(distribution[field])) ||
    !same({ ...valueOf(draft) }, distribution);
  const locked = access !== 'edit' || saving || !!unknown;
  const stale = error === 'REVISION_CONFLICT';

  function failed(code: string) {
    setError(code);
    window.requestAnimationFrame(() => alert.current?.focus());
  }
  function succeeded(result: CatalogItem, from: number) {
    remember(undefined);
    setReason('');
    setAttempted(false);
    setKept(false);
    if (result.distribution) setDraft(draftOf(result.distribution));
    setSaved(true);
    onSaved(result, from);
    // the Save button turns off once the queue is saved, so the keyboard needs somewhere to continue
    window.requestAnimationFrame(() => confirmation.current?.focus());
  }
  const codeOf = (failure: unknown) =>
    failure instanceof CatalogApiError ? failure.code : 'FAILED';

  function send(command: Command) {
    setSaving(true);
    setSaved(false);
    setError(undefined);
    remember(command.commandId);
    api
      .queue(queue.id, command)
      .then(
        (result) => {
          if (alive.current) succeeded(result, command.expectedRevision);
          else remember(undefined);
        },
        (failure: unknown) => {
          if (!alive.current) return;
          if (refused(failure)) remember(undefined);
          failed(codeOf(failure));
        },
      )
      .finally(() => {
        if (alive.current) setSaving(false);
      });
  }

  /** Asks the server whether the last save arrived. If it did not, the form opens again with the draft in it. */
  function check(commandId: string) {
    setSaving(true);
    setSaved(false);
    setError(undefined);
    api
      .command(commandId)
      .then(() => api.queue(queue.id))
      .then(
        (result) => {
          if (alive.current) succeeded(result, (result.configRevision ?? 1) - 1);
        },
        (failure: unknown) => {
          if (!alive.current) return;
          const missing = failure instanceof CatalogApiError && failure.status === 404;
          if (missing) remember(undefined);
          failed(missing ? 'NOT_SAVED' : codeOf(failure));
        },
      )
      .finally(() => {
        if (alive.current) setSaving(false);
      });
  }

  function readLatest() {
    setSaving(true);
    api
      .queue(queue.id)
      .then(
        (result) => {
          if (!alive.current) return;
          setError(undefined);
          onRead(result);
          window.requestAnimationFrame(() => heading.current?.focus());
        },
        (failure: unknown) => {
          if (alive.current) failed(codeOf(failure));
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
  const readOnly = access === 'read' || access === 'notReady';
  const reading = (label: string, value: string) => (
    <dl className="vr-reading">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </dl>
  );
  const number = (field: NumberField) =>
    readOnly ? (
      reading(t(`distribution.${field}.label`), draft[field])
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

  const noBackup = !!queues && !backupOptions.length;
  // Select ties its description to the button only if it is there from the first render
  const loadedKey = queues ? 'loaded' : 'loading';

  return (
    <section
      ref={form}
      className="vr-distribution"
      aria-labelledby={headingId}
      aria-busy={saving || (!access && !loadFailed)}
    >
      <h3 ref={heading} id={headingId} tabIndex={-1}>
        {t('distribution.title')}
      </h3>
      <p className="vr-hint">{t('distribution.scope')}</p>
      {readOnly ? <p className="vr-note">{t(`distribution.access.${access}`)}</p> : null}
      {kept ? (
        <div className="vr-note" role="status">
          <p>{t('distribution.kept')}</p>
          <Button
            onPress={() => {
              setDraft(draftOf(distribution));
              setKept(false);
            }}
            isDisabled={saving}
          >
            {t('distribution.useSaved')}
          </Button>
        </div>
      ) : null}
      {loadFailed ? (
        <div role="alert" className="vr-alert">
          <p>{t('errors.FAILED')}</p>
          <Button onPress={load}>{t('retry')}</Button>
        </div>
      ) : null}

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

      <fieldset className="vr-group">
        <legend>{t('distribution.serviceGroup')}</legend>
        {number('slaThresholdSec')}
        {number('slaTargetPct')}
      </fieldset>

      {readOnly ? null : (
        <div className="vr-save">
          <TextField
            label={t('config.reason')}
            value={reason}
            onChange={setReason}
            isDisabled={locked}
            {...shown('reason')}
          />
          <Button variant="primary" onPress={save} isDisabled={locked || !dirty || stale}>
            {t('distribution.save')}
          </Button>
          <p role="status" className="vr-hint">
            {saving
              ? t('saving')
              : !access && !loadFailed
                ? t('loading')
                : access && !dirty && !unknown && !saved
                  ? t('distribution.unchanged')
                  : ''}
          </p>
        </div>
      )}
      {saved ? (
        <p ref={confirmation} role="status" tabIndex={-1} className="vr-note">
          {t('distribution.saved')}
        </p>
      ) : null}
      {error || unknown ? (
        <div ref={alert} role="alert" tabIndex={-1} className="vr-error">
          {saving ? null : (
            <>
              <p>
                {unknown
                  ? t('distribution.unknown')
                  : t(`distribution.errors.${error}`, {
                      defaultValue: t(`errors.${error}`, { defaultValue: t('errors.FAILED') }),
                    })}
              </p>
              {unknown ? (
                <Button onPress={() => check(unknown)}>{t('distribution.check')}</Button>
              ) : stale ? (
                <Button onPress={readLatest}>{t('distribution.readLatest')}</Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
