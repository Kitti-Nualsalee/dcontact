import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@d-contact/ui-react';
import { AgentApiError } from './agent-api-error.js';

/** of the call in hand: `paused` is what the Agent asked for, `confirmed` whether telephony has done it */
export interface RecordingState {
  paused: boolean;
  confirmed: boolean;
  /** false: the queue records, but this call has no recording (yet) */
  started?: boolean;
  /** numbers the requests of this call, so that an old snapshot never replaces a newer answer */
  request?: number;
}

export interface RecordingAnswer {
  confirmed: boolean;
  request: number;
}

type View =
  | 'absent'
  | 'on'
  | 'pausing'
  | 'paused'
  | 'unpaused'
  | 'refusedPause'
  | 'resuming'
  | 'unresumed'
  | 'refusedResume';

const REREAD_MS = 3_000;
/** about as long as a confirmation can still be on its way */
const REREADS = 10;

export interface RecordingControlState {
  view: View;
  ask(paused: boolean): void;
}

/**
 * AM2.4: pauses the recording while a customer gives card details. "paused" appears only after telephony
 * confirmed it. Held by the page, not by the bar, so that moving to a chat and back does not lose the answer.
 */
export function useRecordingControl({
  interactionId,
  recording,
  onChange,
  reread,
}: {
  interactionId: string | undefined;
  recording: RecordingState | undefined;
  /** rejects when the request itself failed */
  onChange: ((interactionId: string, paused: boolean) => Promise<RecordingAnswer>) | undefined;
  reread(): void;
}): RecordingControlState | undefined {
  const [local, setLocal] = useState<{ interactionId: string; view: View; request: number }>();
  const own = local && local.interactionId === interactionId ? local : undefined;
  const busy = own?.view === 'pausing' || own?.view === 'resuming';
  const reading = useRef(reread);
  reading.current = reread;

  const { paused, confirmed, started, request = 0 } = recording ?? {};
  const unconfirmed = own?.view === 'unpaused' || own?.view === 'unresumed';
  // an answer holds until a snapshot of a newer request, or one that confirms the same request
  const holds =
    own &&
    (busy || request < own.request || (request === own.request && !(confirmed && unconfirmed)));

  const view: View | undefined =
    !recording || !interactionId
      ? undefined
      : holds
        ? own.view
        : started === false
          ? 'absent'
          : confirmed
            ? paused
              ? 'paused'
              : 'on'
            : paused
              ? 'unpaused'
              : 'unresumed';

  // a late confirmation, or a recording that starts just after the answer, comes with no event of its own
  const waiting = view === 'absent' || view === 'unpaused' || view === 'unresumed';
  useEffect(() => {
    if (!waiting) return;
    let left = REREADS;
    const timer = setInterval(() => {
      reading.current();
      if (--left <= 0) clearInterval(timer);
    }, REREAD_MS);
    return () => clearInterval(timer);
  }, [waiting, interactionId]);

  if (!view || !interactionId || !onChange) return undefined;
  return {
    view,
    ask(next) {
      if (busy) return;
      const known = Math.max(request, own?.request ?? 0);
      setLocal({ interactionId, view: next ? 'pausing' : 'resuming', request: known });
      onChange(interactionId, next)
        .then((done) => ({
          view: (next
            ? done.confirmed
              ? 'paused'
              : 'unpaused'
            : done.confirmed
              ? 'on'
              : 'unresumed') as View,
          request: done.request,
        }))
        .catch((error: unknown) => {
          // refused: nothing was asked of telephony. Anything else may have reached it.
          const refused = error instanceof AgentApiError && [403, 404, 409].includes(error.status);
          const view: View = next
            ? refused
              ? 'refusedPause'
              : 'unpaused'
            : refused
              ? 'refusedResume'
              : 'unresumed';
          return { view, request: refused ? known : known + 1 };
        })
        .then((answer) => {
          setLocal((last) =>
            last?.interactionId === interactionId ? { interactionId, ...answer } : last,
          );
          reading.current();
        });
    },
  };
}

type ActionLabel = 'pause' | 'resume' | 'retryPause' | 'retryResume';

const ICONS: Record<'on' | 'paused' | 'wait' | 'alarm' | 'absent', string> = {
  on: 'M12 7a5 5 0 1 0 0 10a5 5 0 0 0 0 -10',
  paused: 'M8 5v14 M16 5v14',
  wait: 'M12 3a9 9 0 1 0 9 9',
  alarm: 'M12 9v4 M12 16h.01 M12 3l10 18h-20z',
  absent: 'M5 12h14',
};

/** one place for the button that has the focus: it must not be replaced while the Agent works by keyboard */
export function RecordingBar({ view, ask }: RecordingControlState) {
  const { t } = useTranslation('workspace');
  const bar = useRef<HTMLElement>(null);
  const busy = view === 'pausing' || view === 'resuming';
  const alarm =
    view === 'unpaused' ||
    view === 'refusedPause' ||
    view === 'unresumed' ||
    view === 'refusedResume';
  // the customer may be about to speak: these interrupt, the rest is announced politely
  const urgent = view === 'unpaused' || view === 'refusedPause';
  const tone = alarm
    ? 'alarm'
    : busy
      ? 'wait'
      : view === 'paused' || view === 'absent'
        ? view
        : 'on';
  const actions: Record<View, { paused: boolean; label: ActionLabel }> = {
    on: { paused: true, label: 'pause' },
    absent: { paused: true, label: 'pause' },
    pausing: { paused: true, label: 'pause' },
    paused: { paused: false, label: 'resume' },
    unpaused: { paused: true, label: 'retryPause' },
    refusedPause: { paused: true, label: 'retryPause' },
    resuming: { paused: false, label: 'resume' },
    unresumed: { paused: false, label: 'retryResume' },
    refusedResume: { paused: false, label: 'retryResume' },
  };
  const primary = actions[view];
  const other: { paused: boolean; label: ActionLabel } | undefined =
    view === 'unpaused'
      ? { paused: false, label: 'resume' }
      : view === 'unresumed'
        ? { paused: true, label: 'pause' }
        : undefined;
  const text = t(`recordingControl.${view}`);
  return (
    <section
      ref={bar}
      className="aw-recording"
      aria-label={t('recordingControl.title')}
      data-tone={tone}
    >
      <svg
        className="aw-recording-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d={ICONS[tone]} />
      </svg>
      <div className="aw-recording-text">
        <p role="status">{urgent ? null : text}</p>
        <p role="alert">{urgent ? text : null}</p>
      </div>
      {view === 'absent' ? null : (
        <div className="aw-recording-actions">
          <Button
            size="sm"
            variant="secondary"
            isPending={busy}
            onPress={() => ask(primary.paused)}
          >
            {t(`recordingControl.${primary.label}`)}
          </Button>
          {other ? (
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                // this button goes away with the state it belongs to
                bar.current?.querySelector('button')?.focus();
                ask(other.paused);
              }}
            >
              {t(`recordingControl.${other.label}`)}
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}
