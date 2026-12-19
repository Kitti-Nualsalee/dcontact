/**
 * The Work tab (#1340): whether this app takes work, who else holds it, and the Agent's state. Moving work here and
 * stopping are confirmed first; Workspace keeps working as before when the Agent does not use this tab.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@d-contact/ui-react';
import type { AgentSnapshot, AgentState } from '../../../../packages/agent-work/src/agent-api';
import type { WorkSessionHolder } from '../../../workspace/src/work-session';
import type { StateChange, Work } from './use-work';

const ERROR_CODES = [
  'VOICE_DEVICE_NOT_READY',
  'AGENT_SIP_NOT_READY',
  'WORK_SESSION_BUSY',
  'WORK_SESSION_CHANGED',
  'NOT_READY_REASON_INACTIVE',
  'NOT_READY_REASON_REQUIRED',
  'PHONE_CALL_ACTIVE',
  'VOICE_DEVICE_BUSY',
  'DEVICE_OFFLINE',
  'VOICE_DEVICE_CHANGED',
  'STOP_FAILED',
] as const;

/** the message key of a server code; codes without their own text share one */
export function errorKey(code: string) {
  const known = ERROR_CODES.find((item) => item === code);
  return `work.errors.${known ?? 'default'}` as const;
}

export function stateTone(state: AgentState | undefined): 'ok' | 'warn' | 'busy' | 'idle' {
  if (state === 'AVAILABLE') return 'ok';
  if (state === 'BREAK') return 'warn';
  // in a call or after it: not a fault, so not the danger colour
  if (state === 'RESERVED' || state === 'BUSY' || state === 'ACW') return 'busy';
  return 'idle';
}

/** when something opens below the control that was pressed, the focus returns there as it closes */
function useReturnFocus() {
  const opener = useRef<Element | null>(document.activeElement);
  useEffect(
    () => () => {
      const element = opener.current;
      if (element instanceof HTMLElement && element.isConnected) element.focus();
    },
    [],
  );
}

function useStateLabel() {
  const { t, i18n } = useTranslation();
  return (work: Work) => {
    const snapshot: AgentSnapshot | undefined = work.snapshot;
    if (!snapshot) return t('work.checking');
    if (snapshot.state === 'BREAK' && snapshot.reasonCode) {
      const reason = work.reasons.find((item) => item.code === snapshot.reasonCode);
      // reasons not loaded yet: say "not ready" rather than show the raw code
      if (!reason) return t('work.states.BREAK');
      return t('work.stateWithReason', {
        reason: i18n.language === 'th' ? reason.labelTh : reason.labelEn,
      });
    }
    if (snapshot.systemReason) return t(`work.system.${snapshot.systemReason}.state`);
    return t(`work.states.${snapshot.state}`);
  };
}

function StatusChoices(props: { work: Work; onDone(): void }) {
  const { t, i18n } = useTranslation();
  const { work } = props;
  const current = work.snapshot;
  const list = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('button')?.focus();
  }, [work.policy]);
  // the list closes once the server took the change; on an error it stays open with the reason
  const change = (next: StateChange) =>
    void work.setState(next).then((ok) => {
      if (ok) props.onDone();
    });
  const options: {
    key: string;
    label: string;
    tone: 'ok' | 'warn' | 'idle';
    selected: boolean;
    pick(): void;
  }[] = [
    {
      key: 'AVAILABLE',
      label: t('work.states.AVAILABLE'),
      tone: 'ok',
      selected: current?.state === 'AVAILABLE',
      pick: () => change({ state: 'AVAILABLE' }),
    },
    // the tenant's agent policy decides whether Not Ready without a reason is allowed
    ...(work.policy === 'ready' && !work.reasonRequired
      ? [
          {
            key: 'BREAK',
            label: t('work.states.BREAK'),
            tone: 'warn' as const,
            selected: current?.state === 'BREAK' && !current.reasonCode,
            pick: () => change({ state: 'BREAK' }),
          },
        ]
      : []),
    ...work.reasons.map((reason) => ({
      key: reason.code,
      label: t('work.stateWithReason', {
        reason: i18n.language === 'th' ? reason.labelTh : reason.labelEn,
      }),
      tone: 'warn' as const,
      selected: current?.state === 'BREAK' && current.reasonCode === reason.code,
      pick: () => change({ state: 'BREAK', reasonCode: reason.code }),
    })),
    {
      key: 'OFFLINE',
      label: t('work.states.OFFLINE'),
      tone: 'idle',
      selected: current?.state === 'OFFLINE',
      pick: () => change({ state: 'OFFLINE' }),
    },
  ];
  return (
    <div
      ref={list}
      className="dpd-options-block"
      onKeyDown={(event) => {
        if (event.key === 'Escape') props.onDone();
      }}
    >
      <div className="dpd-options" role="group" aria-label={t('work.stateList')}>
        {options.map((option) => (
          <button
            type="button"
            key={option.key}
            aria-pressed={option.selected}
            data-tone={option.tone}
            disabled={work.pending}
            onClick={option.pick}
          >
            <span className="dpd-dot-tone" aria-hidden="true" />
            {option.label}
          </button>
        ))}
      </div>
      {work.policy === 'loading' ? (
        <p className="dpd-small" role="status">
          {t('work.reasonsLoading')}
        </p>
      ) : work.policy === 'error' ? (
        <>
          <p className="dpd-error" role="alert">
            {t('work.reasonsFailed')}
          </p>
          <Button size="sm" onPress={work.loadPolicy}>
            {t('work.retry')}
          </Button>
        </>
      ) : work.reasonRequired && work.reasons.length === 0 ? (
        <p className="dpd-small" role="status">
          {t('work.noReasons')}
        </p>
      ) : null}
    </div>
  );
}

function Confirm(props: { text: string; yes: string; onYes(): void; onNo(): void }) {
  const { t } = useTranslation();
  const group = useRef<HTMLDivElement>(null);
  const text = useId();
  useReturnFocus();
  // the safe answer has the focus, and Esc is "cancel"
  useEffect(() => group.current?.querySelector('button')?.focus(), []);
  return (
    <div
      ref={group}
      className="dpd-confirm"
      role="group"
      aria-labelledby={text}
      onKeyDown={(event) => {
        if (event.key === 'Escape') props.onNo();
      }}
    >
      <p id={text}>{props.text}</p>
      <div className="dpd-row">
        <Button onPress={props.onNo}>{t('work.cancel')}</Button>
        <Button variant="primary" onPress={props.onYes}>
          {props.yes}
        </Button>
      </div>
    </div>
  );
}

function Holder(props: { work: Work; holder: WorkSessionHolder }) {
  const { t } = useTranslation();
  const { work, holder } = props;
  const [confirming, setConfirming] = useState(false);
  const place = t(`work.places.${holder.surface}`);
  // #1340 a place that stopped answering with only wrap-ups left: they can be finished here after moving
  const movable = !holder.busy || holder.takeoverable === true;
  const count = holder.wrapupCount ?? 0;
  return (
    <>
      <h2>{t('work.heldElsewhere', { place })}</h2>
      <p className="dpd-hint">
        {holder.takeoverable
          ? t('work.lapsedBody', { place, count })
          : t('work.moveBody', { place })}
      </p>
      {!movable ? (
        <p className="dpd-muted-note" role="status">
          {count > 0
            ? t('work.moveBusyWrapups', { place, count })
            : t('work.moveBusyAt', { place })}
        </p>
      ) : (
        <>
          <Button
            className="dpd-wide"
            variant="primary"
            aria-expanded={confirming}
            onPress={() => setConfirming(true)}
          >
            {t('work.moveHere')}
          </Button>
          {confirming ? (
            <Confirm
              text={t(holder.takeoverable ? 'work.lapsedConfirm' : 'work.moveConfirm', {
                place,
                count,
              })}
              yes={t('work.moveHere')}
              onNo={() => setConfirming(false)}
              onYes={() => {
                setConfirming(false);
                work.moveHere();
              }}
            />
          ) : null}
        </>
      )}
    </>
  );
}

export function WorkTab(props: { work: Work }) {
  const { t } = useTranslation();
  const { work } = props;
  const label = useStateLabel();
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { lease } = work;
  const rejection = lease.phase === 'standby' ? lease.rejection : undefined;
  const loss = lease.phase === 'standby' || lease.phase === 'error' ? lease.loss : undefined;

  let body;
  if (!work.agentKnown || lease.phase === 'idle' || lease.phase === 'checking') {
    body = (
      <div role="status">
        <h2>{t('work.checking')}</h2>
      </div>
    );
  } else if (lease.phase === 'error') {
    body = (
      <>
        <h2>{t('work.notStarted')}</h2>
        <p className="dpd-error" role="alert">
          {t('work.error')}
        </p>
      </>
    );
  } else if (lease.phase === 'acquiring' || lease.phase === 'takingOver') {
    body = (
      <div role="status">
        <h2>{t('work.starting')}</h2>
      </div>
    );
  } else if (lease.phase === 'held') {
    const snapshot = work.snapshot;
    // the state cannot change, and work is not given up, while a call or wrap-up is open
    const blocked = work.busy;
    body = (
      <>
        <h2>{t('work.working')}</h2>
        <p className="dpd-state" data-tone={stateTone(snapshot?.state)} role="status">
          <span className="dpd-dot-tone" aria-hidden="true" />
          {label(work)}
        </p>
        {snapshot?.systemReason ? (
          <p className="dpd-muted-note">{t(`work.system.${snapshot.systemReason}.notice`)}</p>
        ) : null}
        <Button
          className="dpd-wide"
          variant="primary"
          aria-expanded={choosing}
          isDisabled={!snapshot || blocked || work.pending}
          onPress={() => setChoosing(true)}
        >
          {t('work.changeState')}
        </Button>
        {choosing ? (
          <>
            <StatusChoices work={work} onDone={() => setChoosing(false)} />
            <Button onPress={() => setChoosing(false)}>{t('work.done')}</Button>
          </>
        ) : null}
        <Button
          className="dpd-wide"
          aria-expanded={stopping}
          isDisabled={blocked}
          onPress={() => setStopping(true)}
        >
          {t('work.stop')}
        </Button>
        {stopping && !blocked ? (
          <Confirm
            text={t('work.stopConfirm')}
            yes={t('work.stop')}
            onNo={() => setStopping(false)}
            onYes={() => {
              setStopping(false);
              void work.stop();
            }}
          />
        ) : null}
        {blocked ? (
          <p className="dpd-small" role="status">
            {t('work.errors.WORK_SESSION_BUSY')}
          </p>
        ) : !snapshot ? (
          <p className="dpd-small" role="status">
            {t('work.checking')}
          </p>
        ) : null}
      </>
    );
  } else if (work.holderIsThisApp && lease.holder) {
    // the lease this app held before it closed or crashed: take it back (it is our own, so no confirm), unless
    // a call or wrap-up is still open on it, which has to end first
    body = (
      <>
        <h2>{t('work.leftHere')}</h2>
        <p className="dpd-hint">{t('work.leftHereBody')}</p>
        {lease.holder.busy && !lease.holder.takeoverable ? (
          <p className="dpd-muted-note" role="status">
            {t('work.moveBusy')}
          </p>
        ) : (
          <Button className="dpd-wide" variant="primary" onPress={work.moveHere}>
            {t('work.resume')}
          </Button>
        )}
      </>
    );
  } else if (lease.holder) {
    body = <Holder work={work} holder={lease.holder} />;
  } else {
    body = (
      <>
        <h2>{t('work.notStarted')}</h2>
        <p className="dpd-hint">{t('work.notStartedBody')}</p>
        <Button className="dpd-wide" variant="primary" onPress={work.start}>
          {t('work.start')}
        </Button>
      </>
    );
  }

  return (
    <div className="dpd-page dpd-work">
      <div className="dpd-work-body">{body}</div>
      {loss && lease.phase !== 'held' ? (
        <p className="dpd-hint" role="status">
          {t(`work.loss.${loss}`)}
        </p>
      ) : null}
      {rejection ? (
        <p className="dpd-error" role="alert">
          {t(`work.rejection.${rejection}`)}
        </p>
      ) : null}
      {work.error ? (
        <p className="dpd-error" role="alert">
          {t(errorKey(work.error))}
        </p>
      ) : null}
    </div>
  );
}
