/**
 * Wrap-up after a call taken in D-Phone desktop (#1340), as the call's queue asks: outcome and note (`VOICE_NOTE_V1`)
 * or outcome only (`LEGACY`), like Workspace and the phone app. Until it is saved the server routes no new call to this
 * Agent, so it takes the whole window.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, TextField } from '@d-contact/ui-react';
import {
  DISPOSITIONS,
  NOTE_MAX,
  wrapupNote,
  type Disposition,
  type DispositionChoices,
  type WrapupPolicy,
} from '../../../../packages/agent-work/src/agent-api';
import {
  choiceForSubmit,
  choiceName,
  effectiveChoice,
  groupChoices,
} from '../../../../packages/agent-work/src/dispositions';
import { errorKey } from './work-tab';
import { wrapupKeys } from './wrapup-wording';

/** how often a save at the end of the time limit is tried again */
const RETRY_MS = 15_000;
const clock = (left: number) => `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;

export function WrapupScreen(props: {
  caller: string | null;
  /** #1340 the work is a chat, not a call */
  chat?: boolean;
  /** #1340 how many other wrap-ups wait behind this one */
  more?: number;
  policy: WrapupPolicy;
  pending: boolean;
  onSave(
    outcome: { disposition?: Disposition; dispositionId?: string },
    note: string,
    /** AM2.2: the queue's time limit passed */
    timedOut?: boolean,
  ): Promise<boolean>;
  /** AM3: the results of the queue; resolves null when the deployment has none, rejects when it cannot be read */
  loadChoices(): Promise<DispositionChoices | null>;
  /** the server code of the last failure */
  error?: string;
  /** #1340 the line is still up (e.g. a consult leg): the Agent can end it from here */
  onHangup?(): void;
}) {
  const { t, i18n } = useTranslation();
  const [disposition, setDisposition] = useState<Disposition>();
  const [dispositionId, setDispositionId] = useState<string>();
  const [notOffered, setNotOffered] = useState(false);
  // a LEGACY queue has no choices: its outcome is the two fixed kinds and nothing is loaded
  const [choices, setChoices] = useState<'loading' | 'legacy' | 'error' | DispositionChoices>(
    props.policy === 'VOICE_NOTE_V1' ? 'loading' : 'legacy',
  );
  const { loadChoices } = props;
  const load = useCallback(() => {
    let current = true;
    loadChoices().then(
      (result) => current && setChoices(result ?? 'legacy'),
      () => current && setChoices('error'),
    );
    return () => {
      current = false;
    };
  }, [loadChoices]);
  useEffect(() => {
    if (props.policy !== 'VOICE_NOTE_V1') return;
    return load();
    // once per wrap-up: the screen is keyed by the interaction
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (props.error !== 'DISPOSITION_NOT_OFFERED') return;
    // disabled meanwhile: read the list again and ask again
    setDispositionId(undefined);
    setNotOffered(true);
    setChoices('loading');
    return load();
  }, [props.error, load]);
  useEffect(
    // an Admin changed the limit meanwhile: read what is left
    () => (props.error === 'WRAPUP_LIMIT_NOT_REACHED' ? load() : undefined),
    [props.error, load],
  );
  const choiceSet = typeof choices === 'object' ? choices : undefined;
  // only a missing endpoint means the two fixed outcomes; a failed read blocks saving until it loads
  const outcome =
    choices === 'error'
      ? null
      : choiceSet
        ? choiceForSubmit(choiceSet, dispositionId)
        : disposition
          ? { disposition }
          : null;
  const shown = choiceSet ? effectiveChoice(choiceSet, dispositionId) : undefined;
  // AM2.2: the queue's note template; as it came, it is not a note yet
  const template = choiceSet?.noteTemplate;
  const [typed, setNote] = useState<string>();
  const note = typed ?? template ?? '';
  const unfilled = template !== undefined && note.trim() === template;
  const [failed, setFailed] = useState(false);
  const withNote = props.policy === 'VOICE_NOTE_V1';
  const valid = outcome !== null && (!withNote || (wrapupNote(note) !== undefined && !unfilled));
  const count = Array.from(note.trim()).length;

  const closesAt = choiceSet?.closesAt;
  const [now, setNow] = useState(() => Date.now());
  const left = closesAt === undefined ? undefined : Math.max(0, Math.ceil((closesAt - now) / 1000));
  const timeUp = left === 0;
  useEffect(() => {
    if (closesAt === undefined || timeUp) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [closesAt, timeUp]);
  // what the Agent wrote and nothing has saved yet
  const written = withNote && !unfilled ? note.trim() : '';
  const saving = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const save = async (timedOut = false) => {
    if (!outcome || props.pending || saving.current) return;
    saving.current = true;
    const saved = await props.onSave(
      outcome,
      // at the end of the time, as much as the server takes
      timedOut ? Array.from(written).slice(0, NOTE_MAX).join('').trim() : note,
      timedOut || undefined,
    );
    saving.current = false;
    if (mounted.current) setFailed(!saved);
  };
  const saveNow = useRef(save);
  saveNow.current = save;
  useEffect(() => {
    if (!timeUp) return;
    // what is there is saved, and tried again while the server still waits for it
    void saveNow.current(true);
    const retry = setInterval(() => void saveNow.current(true), RETRY_MS);
    return () => clearInterval(retry);
  }, [timeUp]);

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const outcomeTitle = useId();
  const options = (
    items: { id: string; label: string; selected: boolean; pick(): void }[],
    labelledBy: string,
  ): ReactNode => (
    <div className="dpd-options" role="group" aria-labelledby={labelledBy}>
      {items.map((item) => (
        <button
          type="button"
          key={item.id}
          aria-pressed={item.selected}
          disabled={props.pending}
          onClick={item.pick}
        >
          {item.label}
        </button>
      ))}
    </div>
  );

  return (
    <main className="dpd-page dpd-wrapup">
      <div className="dpd-wrapup-head">
        <p className="dpd-hint">{t(props.chat ? 'wrapup.endedChat' : 'wrapup.ended')}</p>
        <h1 ref={heading} tabIndex={-1}>
          {t(wrapupKeys(props.chat).title)}
        </h1>
        {props.caller ? <p className="dpd-number">{props.caller}</p> : null}
        {props.more ? (
          <p className="dpd-hint" role="status">
            {t('wrapup.more', { count: props.more })}
          </p>
        ) : null}
        {left !== undefined ? (
          <p
            className="dpd-wrapup-time"
            data-urgent={left <= 30 || undefined}
            role={timeUp ? 'alert' : 'timer'}
          >
            {timeUp
              ? t(failed ? 'wrapup.timeUpFailed' : 'wrapup.timeUp')
              : t('wrapup.timeLeft', { time: clock(left) })}
          </p>
        ) : null}
      </div>

      <section className="dpd-group" aria-labelledby={outcomeTitle}>
        <h2 id={outcomeTitle}>{t('wrapup.outcome')}</h2>
        {choices === 'loading' ? (
          <p className="dpd-hint" role="status">
            {t('wrapup.loadingChoices')}
          </p>
        ) : choices === 'error' ? (
          <>
            <p className="dpd-error" role="alert">
              {t('wrapup.loadChoicesFailed')}
            </p>
            <Button
              onPress={() => {
                setChoices('loading');
                load();
              }}
            >
              {t('wrapup.retry')}
            </Button>
          </>
        ) : choiceSet ? (
          <>
            {groupChoices(choiceSet).map((group, index) => (
              <div key={group.category ?? '-'} className="dpd-field">
                {group.category ? (
                  <span id={`${outcomeTitle}-${index}`}>{group.category}</span>
                ) : null}
                {options(
                  group.items.map((item) => ({
                    id: item.id,
                    label: choiceName(item.name, i18n.language),
                    selected: item.id === shown?.id,
                    pick: () => {
                      setDispositionId(item.id);
                      setNotOffered(false);
                    },
                  })),
                  group.category ? `${outcomeTitle}-${index}` : outcomeTitle,
                )}
              </div>
            ))}
            {!choiceSet.required && choiceSet.defaultDispositionId && !dispositionId && shown ? (
              <p className="dpd-small">
                {t('wrapup.defaultApplies', { name: choiceName(shown.name, i18n.language) })}
              </p>
            ) : null}
          </>
        ) : (
          options(
            DISPOSITIONS.map((item) => ({
              id: item,
              label: t(`wrapup.${item}`),
              selected: item === disposition,
              pick: () => setDisposition(item),
            })),
            outcomeTitle,
          )
        )}
        {notOffered ? (
          <p className="dpd-error" role="alert">
            {t('wrapup.notOffered')}
          </p>
        ) : null}
      </section>

      {withNote ? (
        <section className="dpd-group">
          <TextField
            multiline
            label={t('wrapup.note')}
            placeholder={t('wrapup.notePlaceholder')}
            value={note}
            onChange={setNote}
            description={t('wrapup.noteRule')}
          />
          <p className="dpd-small" data-over={count > NOTE_MAX || undefined}>
            {t('wrapup.noteCount', { count })}
          </p>
          {unfilled ? <p className="dpd-small">{t('wrapup.templateUnfilled')}</p> : null}
        </section>
      ) : null}

      {failed || props.error ? (
        <p className="dpd-error" role="alert">
          {props.error && !failed ? t(errorKey(props.error)) : t('wrapup.failed')}
        </p>
      ) : null}
      {outcome === null && choices !== 'loading' && choices !== 'error' ? (
        <p className="dpd-small">{t('wrapup.pickOutcome')}</p>
      ) : null}
      <Button
        className="dpd-wide"
        variant="primary"
        isDisabled={!valid || props.pending || timeUp}
        onPress={() => void save()}
      >
        {props.pending ? t('wrapup.saving') : t('wrapup.save')}
      </Button>
      <p className="dpd-small">{t(wrapupKeys(props.chat).notice)}</p>
      {props.onHangup ? (
        <Button className="dpd-wide" onPress={props.onHangup}>
          {t('wrapup.hangupOpen')}
        </Button>
      ) : null}
    </main>
  );
}
