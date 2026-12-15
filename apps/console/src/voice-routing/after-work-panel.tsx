import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select, Switch, TextField } from '@d-contact/ui-react';
import type {
  DispositionsApi,
  DispositionsList,
  QueueBindingInput,
  QueueBindingView,
} from '../dispositions/api.js';
import { useText } from '../dispositions/common.js';
import {
  dispositionPath,
  dispositionsError,
  effectiveSet,
  needsReload,
  setChoices,
  type DispositionsErrorKey,
} from '../dispositions/model.js';

/** What the server accepts (apps/api/src/dispositions.ts). */
const LIMIT_SEC = { least: 15, most: 1800, suggested: 60 };
const TEMPLATE_MAX = 1000;
const DEFAULT_SET = '__default__';

interface Draft {
  setId: string | null;
  required: boolean;
  defaultDispositionId: string | null;
  limited: boolean;
  limitSec: string;
  noteTemplate: string;
}
type Field = 'defaultDispositionId' | 'limitSec' | 'noteTemplate';

const draftOf = (binding: QueueBindingView): Draft => ({
  setId: binding.setId,
  required: binding.required,
  defaultDispositionId: binding.defaultDispositionId,
  limited: typeof binding.wrapupLimitSec === 'number',
  limitSec: String(binding.wrapupLimitSec ?? LIMIT_SEC.suggested),
  noteTemplate: binding.noteTemplate ?? '',
});

/** A default is used when the Agent may skip the choice, and when the time limit closes the call. */
const needsDefault = (draft: Draft) => !draft.required || draft.limited;

const inputOf = (draft: Draft): QueueBindingInput => ({
  setId: draft.setId,
  required: draft.required,
  defaultDispositionId: needsDefault(draft) ? draft.defaultDispositionId : null,
  wrapupLimitSec: draft.limited ? Number(draft.limitSec) : null,
  noteTemplate: draft.noteTemplate.trim() || null,
});

const same = (left: Draft, right: Draft) =>
  JSON.stringify(inputOf(left)) === JSON.stringify(inputOf(right));

/**
 * AM2.2: what a queue asks of its Agents after a call. The values belong to the dispositions API, which the
 * Dispositions page writes too; they apply to calls that end after the save.
 */
export function AfterWorkPanel({
  api,
  list,
  binding,
  reload,
  loading,
  loadFailed,
}: {
  api: DispositionsApi;
  list: DispositionsList;
  binding: QueueBindingView;
  reload(): void;
  loading: boolean;
  /** the last read failed: what is shown is from before it */
  loadFailed: boolean;
}) {
  const { t } = useTranslation('voiceRouting');
  const { tx, language } = useText();
  const headingId = useId();
  const [draft, setDraft] = useState(() => draftOf(binding));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [kept, setKept] = useState(false);
  const [error, setError] = useState<DispositionsErrorKey>();
  const form = useRef<HTMLElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = () => window.requestAnimationFrame(() => heading.current?.focus());
  // what the server last said: the answer to a save counts before the list is read again
  const [stored, setStored] = useState(binding);
  const waitsForLatest = useRef(false);

  // values saved elsewhere replace an untouched form; what the Admin typed stays, with a note that says so
  const base = useRef(binding);
  useEffect(() => {
    const before = base.current;
    if (before.updatedAt === binding.updatedAt) return;
    base.current = binding;
    setStored(binding);
    if (waitsForLatest.current) focusHeading();
    waitsForLatest.current = false;
    setError(undefined);
    if (same(draft, draftOf(before)) || same(draft, draftOf(binding))) {
      setDraft(draftOf(binding));
      setKept(false);
    } else setKept(true);
    // runs when another revision arrives, with the draft of that moment
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [binding]);

  const change = (next: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...next }));
    setSaved(false);
    if (error && !needsReload(error)) setError(undefined);
  };
  const set = effectiveSet(draft.setId, list.sets);
  const choices = setChoices(set, list.dispositions);
  const withDefault = needsDefault(draft);

  const problems: Partial<Record<Field, string>> = {};
  if (withDefault && !choices.some((item) => item.id === draft.defaultDispositionId))
    problems.defaultDispositionId = t('afterWork.default.required');
  if (
    draft.limited &&
    (!/^\d+$/.test(draft.limitSec.trim()) ||
      Number(draft.limitSec) < LIMIT_SEC.least ||
      Number(draft.limitSec) > LIMIT_SEC.most)
  )
    problems.limitSec = t('distribution.problems.range', LIMIT_SEC);
  const length = [...draft.noteTemplate.trim()].length;
  if (length > TEMPLATE_MAX)
    problems.noteTemplate = t('afterWork.template.tooLong', { most: TEMPLATE_MAX });
  const shown = (field: Field) =>
    attempted && problems[field]
      ? { isInvalid: true as const, errorMessage: problems[field] }
      : { isInvalid: false as const };

  const dirty = !same(draft, draftOf(stored));
  const stale = !!error && needsReload(error);

  function save() {
    setAttempted(true);
    if (Object.keys(problems).length) {
      window.requestAnimationFrame(() =>
        form.current
          ?.querySelector<HTMLElement>(
            'input[aria-invalid="true"], textarea[aria-invalid="true"], [data-invalid] button',
          )
          ?.focus(),
      );
      return;
    }
    setSaving(true);
    setSaved(false);
    setError(undefined);
    api
      .saveQueue(stored, inputOf(draft))
      .then(
        (result) => {
          base.current = result;
          setStored(result);
          setDraft(draftOf(result));
          setAttempted(false);
          setKept(false);
          setSaved(true);
          reload();
          // the Save button turns off once the queue is saved, so the keyboard needs somewhere to continue
          window.requestAnimationFrame(() => confirmation.current?.focus());
        },
        (failure: unknown) => {
          setError(dispositionsError(failure).key);
          window.requestAnimationFrame(() => alert.current?.focus());
        },
      )
      .finally(() => setSaving(false));
  }

  const setName = (id: string | null) =>
    id === null
      ? t('afterWork.set.tenantDefault', {
          name: list.sets.find((entry) => entry.isDefault)?.name ?? '',
        })
      : (list.sets.find((entry) => entry.id === id)?.name ?? '');
  const chosen = list.dispositions.find((item) => item.id === draft.defaultDispositionId);

  if (!list.canEdit)
    return (
      <section className="vr-distribution" aria-labelledby={headingId}>
        <h3 id={headingId}>{t('afterWork.title')}</h3>
        <p className="vr-note">{t('distribution.access.read')}</p>
        <dl className="vr-reading vr-readings">
          {[
            [t('afterWork.set.label'), setName(binding.setId)],
            [
              t('afterWork.required.label'),
              t(binding.required ? 'afterWork.required.yes' : 'afterWork.required.no'),
            ],
            [
              t('afterWork.default.label'),
              chosen ? dispositionPath(chosen, language) : t('afterWork.none'),
            ],
            [
              t('afterWork.limit.label'),
              binding.wrapupLimitSec
                ? t('afterWork.limit.value', { seconds: binding.wrapupLimitSec })
                : t('afterWork.limit.off'),
            ],
            [t('afterWork.template.label'), binding.noteTemplate ?? t('afterWork.none')],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    );

  return (
    <section ref={form} className="vr-distribution" aria-labelledby={headingId} aria-busy={saving}>
      <h3 id={headingId} ref={heading} tabIndex={-1}>
        {t('afterWork.title')}
      </h3>
      <p className="vr-hint">{t('afterWork.scope')}</p>
      {kept ? (
        <div className="vr-note" role="status">
          <p>{t('distribution.kept')}</p>
          <Button
            isDisabled={saving}
            onPress={() => {
              setDraft(draftOf(stored));
              setKept(false);
              focusHeading();
            }}
          >
            {t('distribution.useSaved')}
          </Button>
        </div>
      ) : null}
      <fieldset className="vr-group">
        <legend>{t('afterWork.outcome')}</legend>
        <Select
          label={t('afterWork.set.label')}
          description={t('afterWork.set.hint')}
          selectedKey={draft.setId ?? DEFAULT_SET}
          onSelectionChange={(key) => {
            const setId = key === DEFAULT_SET ? null : String(key);
            const offered = setChoices(effectiveSet(setId, list.sets), list.dispositions);
            change({
              setId,
              defaultDispositionId: offered.some((item) => item.id === draft.defaultDispositionId)
                ? draft.defaultDispositionId
                : null,
            });
          }}
          isDisabled={saving}
          options={[
            { id: DEFAULT_SET, label: setName(null) },
            ...list.sets
              .filter((entry) => !entry.isDefault)
              .map((entry) => ({ id: entry.id, label: entry.name })),
          ]}
        />
        <div className="vr-switch">
          <Switch
            isSelected={draft.required}
            onChange={(required) => change({ required })}
            isDisabled={saving}
          >
            {t('afterWork.required.label')}
          </Switch>
          <p className="vr-hint">
            {t(
              !draft.required
                ? 'afterWork.required.noHint'
                : draft.limited
                  ? 'afterWork.required.yesHint'
                  : 'afterWork.required.yesNoDefaultHint',
            )}
          </p>
        </div>
        {withDefault ? (
          <Select
            label={t('afterWork.default.label')}
            description={t(
              draft.required ? 'afterWork.default.limitHint' : 'afterWork.default.hint',
            )}
            placeholder={t('afterWork.default.choose')}
            selectedKey={draft.defaultDispositionId}
            onSelectionChange={(key) =>
              change({ defaultDispositionId: key === null ? null : String(key) })
            }
            isDisabled={saving}
            options={choices.map((item) => ({
              id: item.id,
              label: dispositionPath(item, language),
            }))}
            {...shown('defaultDispositionId')}
          />
        ) : null}
      </fieldset>
      <fieldset className="vr-group">
        <legend>{t('afterWork.time')}</legend>
        <div className="vr-switch">
          <Switch
            isSelected={draft.limited}
            onChange={(limited) => change({ limited })}
            isDisabled={saving}
          >
            {t('afterWork.limit.toggle')}
          </Switch>
          <p className="vr-hint">{t('afterWork.limit.hint')}</p>
        </div>
        {draft.limited ? (
          <TextField
            label={t('afterWork.limit.seconds')}
            description={t('afterWork.limit.range', LIMIT_SEC)}
            inputMode="numeric"
            value={draft.limitSec}
            onChange={(limitSec) => change({ limitSec })}
            isDisabled={saving}
            {...shown('limitSec')}
          />
        ) : null}
      </fieldset>
      <fieldset className="vr-group">
        <legend>{t('afterWork.note')}</legend>
        <TextField
          multiline
          label={t('afterWork.template.label')}
          description={t('afterWork.template.hint', { count: length, most: TEMPLATE_MAX })}
          value={draft.noteTemplate}
          onChange={(noteTemplate) => change({ noteTemplate })}
          isDisabled={saving}
          {...shown('noteTemplate')}
        />
      </fieldset>
      <div className="vr-save">
        <Button variant="primary" onPress={save} isDisabled={saving || !dirty || stale}>
          {t('afterWork.save')}
        </Button>
        <p role="status" className="vr-hint">
          {saving ? t('saving') : !dirty && !saved ? t('distribution.unchanged') : ''}
        </p>
      </div>
      {saved ? (
        <p ref={confirmation} role="status" tabIndex={-1} className="vr-note">
          {t('afterWork.saved')}
        </p>
      ) : null}
      {error ? (
        <div ref={alert} role="alert" tabIndex={-1} className="vr-error">
          <p>{tx(`errors.${error}`, { name: '' })}</p>
          {stale ? (
            <>
              {loadFailed ? <p>{t('afterWork.loadFailed')}</p> : null}
              <Button
                isPending={loading}
                onPress={() => {
                  waitsForLatest.current = true;
                  reload();
                }}
              >
                {t('distribution.readLatest')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
