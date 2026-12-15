import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@d-contact/ui-react';

/** of the call in hand: `paused` is what the Agent asked for, `confirmed` whether telephony has done it */
export interface RecordingState {
  paused: boolean;
  confirmed: boolean;
}

/**
 * AM2.4: pauses the recording while a customer gives card details. It says "paused" only after telephony
 * confirmed it; until then, and when nobody knows, it tells the Agent to wait.
 */
export function RecordingControl({
  recording,
  onChange,
}: {
  recording: RecordingState;
  /** resolves with whether telephony confirmed; rejects when the request itself failed */
  onChange(paused: boolean): Promise<boolean>;
}) {
  const { t } = useTranslation('workspace');
  const [asked, setAsked] = useState<boolean>();
  // the last answer, until the snapshot says something newer
  const [result, setResult] = useState<RecordingState>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => setResult(undefined), [recording.paused, recording.confirmed]);

  const { paused, confirmed } = result ?? recording;
  const ask = (next: boolean) => {
    setAsked(next);
    onChange(next)
      .catch(() => false)
      .then((done) => {
        if (!alive.current) return;
        setResult({ paused: next, confirmed: done });
        setAsked(undefined);
      });
  };
  const busy = asked !== undefined;
  const state = busy
    ? asked
      ? 'pausing'
      : 'resuming'
    : confirmed
      ? paused
        ? 'paused'
        : 'on'
      : paused
        ? 'unpaused'
        : 'unresumed';
  return (
    <section
      className="aw-recording"
      aria-label={t('recordingControl.title')}
      data-state={state}
      aria-busy={busy}
    >
      <p role="status">
        <span className="aw-recording-dot" aria-hidden="true" />
        {t(`recordingControl.${state}`)}
      </p>
      {busy || confirmed ? (
        <Button
          size="sm"
          variant="secondary"
          isPending={busy}
          onPress={() => ask(busy ? asked : !paused)}
        >
          {t((busy ? !asked : paused) ? 'recordingControl.resume' : 'recordingControl.pause')}
        </Button>
      ) : (
        <>
          <Button size="sm" variant="secondary" onPress={() => ask(paused)}>
            {t(paused ? 'recordingControl.retryPause' : 'recordingControl.retryResume')}
          </Button>
          {paused ? (
            <Button size="sm" variant="ghost" onPress={() => ask(false)}>
              {t('recordingControl.resume')}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
