import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Select, Switch } from '@d-contact/ui-react';
import type { QueueTranscription } from './api.js';
import {
  QueuePanelNotes,
  QueuePanelSave,
  reasonIsValid,
  useQueueCommand,
  type QueuePanelProps,
} from './queue-command.js';
import { useFocusAfterRender } from './use-focus-after-render.js';

const LANGUAGES = ['th-TH', 'en-US'];

interface Values {
  recordingEnabled: boolean;
  /** absent from an older API; kept while recording is off, so it is back when recording is */
  pause: boolean | undefined;
  /** absent from an API before AM2.4 */
  transcription: QueueTranscription | undefined;
}

/** What the server stores: without a recording there is nothing to transcribe. */
const valueOf = (draft: Values): Values => ({
  ...draft,
  transcription: draft.transcription && {
    ...draft.transcription,
    mode: draft.recordingEnabled ? draft.transcription.mode : 'OFF',
  },
});
const same = (left: Values, right: Values) =>
  left.recordingEnabled === right.recordingEnabled &&
  left.pause === right.pause &&
  left.transcription?.mode === right.transcription?.mode &&
  left.transcription?.language === right.transcription?.language;

/** AM2.4: whether the calls of one managed queue are recorded and transcribed. */
export function RecordingPanel(panel: QueuePanelProps) {
  const { t } = useTranslation('voiceRouting');
  const headingId = useId();
  const recordHint = useId();
  const transcribeHint = useId();
  const pauseHint = useId();
  const { queue } = panel;
  const values: Values = {
    recordingEnabled: queue.recordingEnabled ?? false,
    pause: queue.recordingPauseEnabled,
    transcription: queue.transcription,
  };
  const [draft, setDraft] = useState(values);
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const focusLater = useFocusAfterRender();
  const [kept, setKept] = useState(false);
  const form = useRef<HTMLElement>(null);
  const command = useQueueCommand({
    ...panel,
    panel: 'recording',
    onSaved(result, from) {
      setReason('');
      setAttempted(false);
      setKept(false);
      setDraft({
        recordingEnabled: result.recordingEnabled ?? false,
        pause: result.recordingPauseEnabled,
        transcription: result.transcription,
      });
      panel.onSaved(result, from);
    },
  });
  const { readOnly, locked, capabilities } = command;

  // values saved elsewhere replace an untouched form; what the Admin typed stays, with a note that says so
  const base = useRef(values);
  useEffect(() => {
    const before = base.current;
    if (same(before, values)) return;
    base.current = values;
    if (same(valueOf(draft), before) || same(valueOf(draft), values)) {
      setDraft(values);
      setKept(false);
    } else setKept(true);
    // runs when other values arrive, with the draft of that moment
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    values.recordingEnabled,
    values.pause,
    values.transcription?.mode,
    values.transcription?.language,
  ]);

  const change = (next: Partial<Values>) => {
    setDraft((current) => ({ ...current, ...next }));
    command.touched();
  };
  const effective = valueOf(draft);
  const dirty = !same(effective, values);
  const { transcription } = draft;
  const transcribes = !!effective.transcription && effective.transcription.mode !== 'OFF';
  const serviceOff = !!capabilities && !capabilities.transcription?.ready;
  // the server refuses to turn it on where nothing transcribes; a queue that has it may keep it or turn it off
  const unavailable = serviceOff && values.transcription?.mode === 'OFF';

  function save() {
    setAttempted(true);
    if (!reasonIsValid(reason)) {
      focusLater(() => form.current?.querySelector<HTMLElement>('[data-invalid] input'));
      return;
    }
    const next = effective.transcription;
    const changed =
      next?.mode !== values.transcription?.mode ||
      next?.language !== values.transcription?.language;
    // only what changed, so the audit names only that
    command.save(reason, {
      ...(effective.recordingEnabled !== values.recordingEnabled
        ? { recordingEnabled: effective.recordingEnabled }
        : {}),
      ...(effective.pause !== values.pause ? { recordingPauseEnabled: effective.pause } : {}),
      ...(next && changed ? { transcription: next } : {}),
    });
  }

  const languageName = (language: string) =>
    LANGUAGES.includes(language) ? t(`recording.languages.${language}` as never) : language;
  const reading = (label: string, value: string) => (
    <dl className="vr-reading vr-readings">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </dl>
  );
  const onOff = (on: boolean) => t(on ? 'recording.on' : 'recording.off');

  return (
    <section
      ref={form}
      className="vr-distribution"
      aria-labelledby={headingId}
      aria-busy={command.saving || (!command.access && !command.loadFailed)}
    >
      <h3 ref={command.heading} id={headingId} tabIndex={-1}>
        {t('recording.title')}
      </h3>
      <p className="vr-hint">{t('recording.scope')}</p>
      <QueuePanelNotes
        command={command}
        kept={kept}
        onUseSaved={() => {
          setDraft(values);
          setKept(false);
        }}
      />

      <fieldset className="vr-group">
        <legend>{t('recording.recordGroup')}</legend>
        {readOnly ? (
          reading(t('recording.record.label'), onOff(draft.recordingEnabled))
        ) : (
          <div className="vr-switch">
            <Switch
              isSelected={draft.recordingEnabled}
              onChange={(recordingEnabled) => change({ recordingEnabled })}
              isDisabled={locked}
              aria-describedby={recordHint}
            >
              {t('recording.record.label')}
            </Switch>
            <p id={recordHint} className="vr-hint">
              {t('recording.record.hint')}
            </p>
          </div>
        )}
        {draft.pause === undefined ? null : readOnly ? (
          reading(t('recording.pause.label'), onOff(draft.pause && draft.recordingEnabled))
        ) : (
          <div className="vr-switch">
            <Switch
              isSelected={draft.pause && draft.recordingEnabled}
              onChange={(pause) => change({ pause })}
              isDisabled={locked || !draft.recordingEnabled}
              aria-describedby={pauseHint}
            >
              {t('recording.pause.label')}
            </Switch>
            <p id={pauseHint} className="vr-hint">
              {t(
                draft.recordingEnabled ? 'recording.pause.hint' : 'recording.pause.needsRecording',
              )}
            </p>
          </div>
        )}
        <div role="status" className="vr-announce">
          {!draft.recordingEnabled && values.recordingEnabled ? (
            <p className="vr-warning">
              {t(
                values.transcription && values.transcription.mode !== 'OFF'
                  ? 'recording.record.stopsBoth'
                  : 'recording.record.stops',
              )}
            </p>
          ) : null}
        </div>
      </fieldset>

      {transcription ? (
        <fieldset className="vr-group">
          <legend>{t('recording.transcribeGroup')}</legend>
          {readOnly ? (
            reading(t('recording.transcribe.label'), onOff(transcribes))
          ) : (
            <div className="vr-switch">
              <Switch
                isSelected={transcribes}
                onChange={(on) =>
                  change({ transcription: { ...transcription, mode: on ? 'AUTOMATIC' : 'OFF' } })
                }
                isDisabled={locked || !draft.recordingEnabled || unavailable}
                aria-describedby={transcribeHint}
              >
                {t('recording.transcribe.label')}
              </Switch>
              <p id={transcribeHint} className="vr-hint">
                {t(
                  unavailable
                    ? 'recording.transcribe.unavailable'
                    : draft.recordingEnabled
                      ? 'recording.transcribe.hint'
                      : 'recording.transcribe.needsRecording',
                )}
              </p>
            </div>
          )}
          {transcribes && serviceOff ? (
            <p className="vr-warning">
              {t(
                readOnly ? 'recording.transcribe.serviceOff' : 'recording.transcribe.keepsUntilOff',
              )}
            </p>
          ) : null}
          {effective.transcription?.mode === 'AUTOMATIC' ? (
            readOnly ? (
              reading(t('recording.language.label'), languageName(transcription.language))
            ) : (
              <Select
                label={t('recording.language.label')}
                description={t('recording.language.hint')}
                selectedKey={transcription.language}
                onSelectionChange={(key) =>
                  key === null
                    ? undefined
                    : change({ transcription: { ...transcription, language: String(key) } })
                }
                isDisabled={locked}
                options={[...new Set([...LANGUAGES, transcription.language])].map((id) => ({
                  id,
                  label: languageName(id),
                }))}
              />
            )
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
        saveLabel={t('recording.save')}
        savedLabel={t('recording.saved')}
        hint={t('recording.busy')}
        errors="recording.errors"
      />
    </section>
  );
}
