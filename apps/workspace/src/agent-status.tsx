/**
 * #938 status picker page after login and the status selector in Workspace (docs/agent-readiness-setup.md)
 * display only — the order of preparing for calls and the API calls live in workspace-app.tsx (same view, no remount)
 */
import { useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Select, type SelectOption } from '@d-contact/ui-react';
import type { AfterWork, NotReadyReason } from './agent-api.js';
import type { VoiceDevice } from './devices/device-api.js';
import { WorkspaceShellSlot } from './shell/workspace-shell-slots.js';

export type StatusChoice =
  | { state: 'AVAILABLE' }
  | { state: 'BREAK'; reasonCode?: string }
  | {
      state: 'OFFLINE';
    };
export type PrepStep = 'lease' | 'mic' | 'phone' | 'ready';
export type PrepStatus = 'wait' | 'run' | 'done' | 'fail';
export type PrepFailure = 'lease' | 'mic' | 'phone' | 'ready' | 'phoneCall';

const LAST_CHOICE_KEY = 'dcontact.workspace.lastStatus';
const PREP_STEPS: PrepStep[] = ['lease', 'mic', 'phone', 'ready'];

/** latest status the Agent chose (remembered per browser), Ready the first time — owner decision item 6 */
export function lastStatusChoice(): StatusChoice {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LAST_CHOICE_KEY) ?? 'null');
    if (value && typeof value === 'object' && 'state' in value) {
      const choice = value as Record<string, unknown>;
      if (choice.state === 'AVAILABLE' || choice.state === 'OFFLINE')
        return { state: choice.state };
      if (choice.state === 'BREAK' && typeof choice.reasonCode === 'string')
        return { state: 'BREAK', reasonCode: choice.reasonCode };
      if (choice.state === 'BREAK' && choice.reasonCode === undefined) return { state: 'BREAK' };
    }
  } catch {
    // unreadable = default
  }
  return { state: 'AVAILABLE' };
}

export function rememberStatusChoice(choice: StatusChoice): void {
  try {
    localStorage.setItem(LAST_CHOICE_KEY, JSON.stringify(choice));
  } catch {
    // if it cannot be remembered, keep using it in this page
  }
}

export function useReasonLabel(): (
  reasons: NotReadyReason[],
  code: string | null | undefined,
) => string {
  const { i18n } = useTranslation('workspace');
  const english = i18n.language.startsWith('en');
  return (reasons, code) => {
    const reason = reasons.find((item) => item.code === code);
    return reason ? (english ? reason.labelEn : reason.labelTh) : (code ?? '');
  };
}

/** self-ticking time in state (m:ss or h:mm:ss) */
export function useElapsed(since: string | null | undefined): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [since]);
  if (!since) return '';
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1_000));
  const h = Math.floor(seconds / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * #1158 U3: the "Ringing device" row of the start page — the Agent's D-Phone devices from the Device Hub.
 * Absent when the deployment does not use the Device Hub.
 */
export interface GateDevices {
  /** undefined = still loading */
  items: readonly VoiceDevice[] | undefined;
  loadFailed: boolean;
  selected: string | undefined;
  onSelect: (deviceId: string) => void;
  /** opens the QR to set up D-Phone on a phone */
  onAddMobile?: () => void;
  onRetry?: () => void;
}

export function StatusGate({
  agentName,
  reasons,
  reasonOptional = false,
  initial,
  preparing,
  steps,
  failure,
  onEnter,
  onFallback,
  devices,
  notice,
  blocked,
}: {
  agentName: string;
  reasons: NotReadyReason[];
  /** #1329 the tenant lets an Agent go Not Ready without choosing a reason */
  reasonOptional?: boolean;
  initial: StatusChoice;
  preparing: boolean;
  steps: Partial<Record<PrepStep, PrepStatus>>;
  failure?: PrepFailure;
  onEnter: (choice: StatusChoice) => void;
  onFallback: () => void;
  devices?: GateDevices;
  /** #1158 U3: work is being taken elsewhere — the move/look-only choice shows on this page, above the card */
  notice?: ReactNode;
  /** #1158 U3: starting is not possible here right now (another place holds the work) */
  blocked?: boolean;
}) {
  const { t } = useTranslation('workspace');
  const reasonLabel = useReasonLabel();
  // #1158 U2: in the v3 shell the status lives at the bottom left of the menu, not the top right
  const shellV3 = useContext(WorkspaceShellSlot).v3;
  const titleId = useId();
  const [state, setState] = useState<StatusChoice['state']>(initial.state);
  const [reasonCode, setReasonCode] = useState<string | undefined>(
    initial.state === 'BREAK' && reasons.some((reason) => reason.code === initial.reasonCode)
      ? initial.reasonCode
      : undefined,
  );
  const choice: StatusChoice | undefined =
    state === 'BREAK'
      ? reasonCode
        ? { state, reasonCode }
        : reasonOptional
          ? { state }
          : undefined
      : { state };
  const showSteps = preparing || failure !== undefined;
  const needsDevice = Boolean(devices) && state !== 'OFFLINE';
  // #1158 U3: with D-Phone devices the phone step is the device, so the fix is about the device
  const failureKey = failure === 'phone' && devices ? 'device' : failure;
  // Not Ready may start without a device (as the fallback does); Ready needs one
  const deviceMissing = needsDevice && state === 'AVAILABLE' && !devices?.selected;

  return (
    <section className="aw-gate" aria-labelledby={titleId}>
      {notice ? <div className="aw-gate-notice">{notice}</div> : null}
      <div className="aw-gate-card">
        <p className="aw-gate-eyebrow">{t('agentStatus.gate.eyebrow')}</p>
        <h2 id={titleId}>{t('agentStatus.gate.title', { name: agentName })}</h2>
        <p className="aw-gate-lead">
          {t(shellV3 ? 'agentStatus.gate.leadV3' : 'agentStatus.gate.lead')}
        </p>
        <fieldset className="aw-gate-options" disabled={preparing}>
          <legend className="aw-visually-hidden">{t('agentStatus.gate.legend')}</legend>
          {(['AVAILABLE', 'BREAK', 'OFFLINE'] as const).map((option) => (
            <div
              key={option}
              className={`aw-gate-option${state === option ? ' aw-gate-option-on' : ''}`}
            >
              <label className="aw-gate-option-label">
                <input
                  type="radio"
                  name="aw-gate-state"
                  value={option}
                  checked={state === option}
                  onChange={() => setState(option)}
                />
                <span
                  className={`aw-gate-dot aw-gate-dot-${option.toLowerCase()}`}
                  aria-hidden="true"
                />
                <span className="aw-gate-option-copy">
                  <strong>{t(`agentStatus.state.${option}`)}</strong>
                  <small>
                    {t(
                      option === 'BREAK' && reasonOptional
                        ? 'agentStatus.gate.hint.BREAK_OPTIONAL'
                        : `agentStatus.gate.hint.${option}`,
                    )}
                  </small>
                </span>
              </label>
              {option === 'BREAK' && state === 'BREAK' ? (
                <div
                  className="aw-gate-reasons"
                  role="radiogroup"
                  aria-label={t('agentStatus.reasonLabel')}
                >
                  {reasons.map((reason) => (
                    <label
                      key={reason.code}
                      className={`aw-gate-pill${reasonCode === reason.code ? ' aw-gate-pill-on' : ''}`}
                    >
                      <input
                        type="radio"
                        name="aw-gate-reason"
                        value={reason.code}
                        checked={reasonCode === reason.code}
                        onChange={() => setReasonCode(reason.code)}
                      />
                      {reasonLabel(reasons, reason.code)}
                    </label>
                  ))}
                  {reasonOptional ? (
                    <label className={`aw-gate-pill${!reasonCode ? ' aw-gate-pill-on' : ''}`}>
                      <input
                        type="radio"
                        name="aw-gate-reason"
                        value=""
                        checked={!reasonCode}
                        onChange={() => setReasonCode(undefined)}
                      />
                      {t('agentStatus.noReason')}
                    </label>
                  ) : null}
                  {reasons.length === 0 && !reasonOptional ? (
                    <p>{t('agentStatus.noReasons')}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </fieldset>
        {needsDevice && devices ? <GateDeviceRow devices={devices} disabled={preparing} /> : null}
        {showSteps ? (
          <ol className="aw-gate-steps" aria-label={t('agentStatus.gate.stepsLabel')}>
            {PREP_STEPS.map((step) => (
              <li key={step} className={`aw-gate-step aw-gate-step-${steps[step] ?? 'wait'}`}>
                <span className="aw-gate-step-mark" aria-hidden="true" />
                {t(`agentStatus.prep.${step}`)}
                <span className="aw-visually-hidden">
                  {' '}
                  {t(`agentStatus.prepStatus.${steps[step] ?? 'wait'}`)}
                </span>
              </li>
            ))}
          </ol>
        ) : null}
        {failureKey ? (
          <div className="aw-gate-failure" role="alert">
            <strong>{t(`agentStatus.failure.${failureKey}.title`)}</strong>
            <span>{t(`agentStatus.failure.${failureKey}.fix`)}</span>
            <div className="aw-gate-actions">
              <Button
                variant="primary"
                isDisabled={!choice || deviceMissing || blocked}
                onPress={() => choice && onEnter(choice)}
              >
                {t('agentStatus.gate.retry')}
              </Button>
              <Button onPress={onFallback} isDisabled={reasons.length === 0}>
                {t('agentStatus.gate.fallback', {
                  reason: reasonLabel(reasons, fallbackReason(reasons)),
                })}
              </Button>
            </div>
          </div>
        ) : (
          <div className="aw-gate-actions">
            <Button
              variant="primary"
              isDisabled={!choice || preparing || deviceMissing || blocked}
              onPress={() => choice && onEnter(choice)}
            >
              {t(preparing ? 'agentStatus.gate.preparing' : 'agentStatus.gate.enter')}
            </Button>
            {state === 'BREAK' && !reasonCode && !reasonOptional ? (
              <span className="aw-gate-note">{t('agentStatus.gate.pickReason')}</span>
            ) : deviceMissing && !preparing ? (
              <span className="aw-gate-note">{t('agentStatus.gate.devices.pick')}</span>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

function GateDeviceRow({ devices, disabled }: { devices: GateDevices; disabled: boolean }) {
  const { t } = useTranslation('workspace');
  const { t: td } = useTranslation('dphone');
  const legendId = useId();
  const items = devices.items;
  return (
    <fieldset className="aw-gate-devices" disabled={disabled} aria-describedby={legendId}>
      <legend>{t('agentStatus.gate.devices.legend')}</legend>
      <p id={legendId} className="aw-gate-devices-hint">
        {t('agentStatus.gate.devices.hint')}
      </p>
      {devices.loadFailed ? (
        <div className="aw-gate-devices-failed" role="alert">
          <span>{t('agentStatus.gate.devices.loadFailed')}</span>
          {devices.onRetry ? (
            <Button size="sm" onPress={devices.onRetry}>
              {t('agentStatus.gate.devices.retry')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {items === undefined ? (
        devices.loadFailed ? null : (
          <div
            className="aw-gate-device aw-gate-device-skeleton"
            role="status"
            aria-label={t('agentStatus.gate.devices.loading')}
          />
        )
      ) : items.length === 0 ? (
        <p className="aw-gate-note">{t('agentStatus.gate.devices.empty')}</p>
      ) : (
        <div className="aw-gate-device-list">
          {items.map((device) => (
            <label
              key={device.deviceId}
              className={`aw-gate-device${devices.selected === device.deviceId ? ' aw-gate-device-on' : ''}${device.online ? '' : ' aw-gate-device-off'}`}
            >
              <input
                type="radio"
                name="aw-gate-device"
                value={device.deviceId}
                checked={devices.selected === device.deviceId}
                disabled={!device.online}
                onChange={() => devices.onSelect(device.deviceId)}
              />
              <span className="aw-gate-option-copy">
                <strong>{device.label}</strong>
                <small>
                  {td(`deviceHub.kind.${device.kind}`)} ·{' '}
                  {device.online
                    ? t('agentStatus.gate.devices.online')
                    : t('agentStatus.gate.devices.offline')}
                </small>
              </span>
            </label>
          ))}
        </div>
      )}
      {devices.onAddMobile ? (
        <Button
          size="sm"
          variant="ghost"
          className="aw-gate-devices-add"
          onPress={devices.onAddMobile}
        >
          {t('agentStatus.gate.devices.addMobile')}
        </Button>
      ) : null}
    </fieldset>
  );
}

/** reason used when preparing for calls fails: back-office work, or if none = the first enabled reason */
export function fallbackReason(reasons: NotReadyReason[]): string | undefined {
  return (reasons.find((reason) => reason.code === 'BACK_OFFICE') ?? reasons[0])?.code;
}

const choiceKey = (choice: StatusChoice) =>
  choice.state === 'BREAK' ? `BREAK:${choice.reasonCode ?? ''}` : choice.state;
/** `BREAK:` with nothing after it = Not Ready without a reason (#1329) */
const keyChoice = (key: string): StatusChoice =>
  key.startsWith('BREAK:')
    ? key.length > 'BREAK:'.length
      ? { state: 'BREAK', reasonCode: key.slice('BREAK:'.length) }
      : { state: 'BREAK' }
    : { state: key === 'AVAILABLE' ? 'AVAILABLE' : 'OFFLINE' };

export function StatusSelector({
  state,
  reasonCode,
  since,
  reasons,
  reasonOptional = false,
  afterWork,
  changedBy,
  systemReason,
  pending,
  systemLabel,
  onChange,
  onAfterWork,
  onEndWork,
  endingWork = false,
}: {
  state: 'OFFLINE' | 'AVAILABLE' | 'RESERVED' | 'BUSY' | 'ACW' | 'BREAK';
  /** #1158 U3: give the work back and return to the start page; absent while work is in hand */
  onEndWork?: () => void;
  endingWork?: boolean;
  /** #1044 what the system state means when it comes from web chat instead of a call */
  systemLabel?: string;
  reasonCode: string | null | undefined;
  changedBy?: 'AGENT' | 'SUPERVISOR' | 'SYSTEM';
  systemReason?: 'MISSED_OFFERS' | 'WORK_CLOSED';
  since: string | null | undefined;
  reasons: NotReadyReason[];
  /** #1329 the tenant lets an Agent go Not Ready without choosing a reason */
  reasonOptional?: boolean;
  afterWork: AfterWork;
  pending: boolean;
  onChange: (choice: StatusChoice) => void;
  onAfterWork: (afterWork: AfterWork) => void;
}) {
  const { t } = useTranslation('workspace');
  const reasonLabel = useReasonLabel();
  const elapsed = useElapsed(since);
  const system = state === 'RESERVED' || state === 'BUSY' || state === 'ACW';
  // a BREAK set by the system without a reason = router cooldown (did not take an offered call); it ends by itself,
  // while one with a `systemReason` stays until the Agent chooses a state. The Agent's own Not Ready without a
  // reason (#1329) is not one
  const cooldown =
    state === 'BREAK' &&
    !reasonCode &&
    !systemReason &&
    changedBy !== 'SUPERVISOR' &&
    changedBy !== 'AGENT';
  const noReason = {
    id: 'BREAK:',
    label: t('agentStatus.notReadyWith', { reason: t('agentStatus.noReason') }),
  };
  const breakLabel = systemReason
    ? t(`agentStatus.system.${systemReason}.state`)
    : t('agentStatus.state.BREAK');
  const options: SelectOption[] = [
    { id: 'AVAILABLE', label: t('agentStatus.state.AVAILABLE') },
    ...reasons.map((reason) => ({
      id: `BREAK:${reason.code}`,
      label: t('agentStatus.notReadyWith', { reason: reasonLabel(reasons, reason.code) }),
    })),
    // a reason the Admin already disabled but the Agent is still in — still show the current value
    ...(state === 'BREAK' && reasonCode && !reasons.some((reason) => reason.code === reasonCode)
      ? [
          {
            id: `BREAK:${reasonCode}`,
            label: t('agentStatus.notReadyWith', { reason: reasonCode }),
            isDisabled: true,
          },
        ]
      : []),
    // #1329 Not Ready without a reason, where allowed; otherwise only the state a Supervisor (or the system) set
    ...(reasonOptional && !systemReason
      ? [noReason]
      : state === 'BREAK' && !reasonCode
        ? [{ id: 'BREAK:', label: breakLabel, isDisabled: true }]
        : []),
    { id: 'OFFLINE', label: t('agentStatus.state.OFFLINE') },
  ];
  const afterWorkOptions: SelectOption[] = [
    { id: 'AVAILABLE', label: t('agentStatus.state.AVAILABLE') },
    ...reasons.map((reason) => ({
      id: `BREAK:${reason.code}`,
      label: t('agentStatus.notReadyWith', { reason: reasonLabel(reasons, reason.code) }),
    })),
    ...(reasonOptional || (afterWork.state === 'BREAK' && !afterWork.reasonCode) ? [noReason] : []),
  ];
  const dotTone = cooldown ? 'break' : state.toLowerCase();
  const currentLabel = cooldown
    ? t('agentStatus.cooldown')
    : system
      ? (systemLabel ?? t(`agentState.${state}`))
      : state === 'BREAK'
        ? reasonCode
          ? t('agentStatus.notReadyWith', { reason: reasonLabel(reasons, reasonCode) })
          : breakLabel
        : t(`agentStatus.state.${state === 'AVAILABLE' ? 'AVAILABLE' : 'OFFLINE'}`);
  const summary = elapsed ? `${currentLabel} · ${elapsed}` : currentLabel;
  return (
    <div className="aw-status-select">
      {/* #1158 U2: what a folded menu shows — the dot with its name for the eye (tooltip) and screen readers */}
      <span className="aw-status-fold" title={summary}>
        <span className={`aw-gate-dot aw-gate-dot-${dotTone}`} aria-hidden="true" />
        <span className="aw-visually-hidden">{summary}</span>
      </span>
      {system || cooldown ? (
        <>
          <span
            className={`aw-chip aw-status-system aw-status-${state.toLowerCase()}`}
            role="status"
          >
            <span className={`aw-gate-dot aw-gate-dot-${dotTone}`} aria-hidden="true" />
            {cooldown
              ? t('agentStatus.cooldown')
              : system && systemLabel
                ? systemLabel
                : t(`agentState.${state}`)}
            {elapsed ? <span className="aw-status-elapsed"> · {elapsed}</span> : null}
          </span>
          {system ? (
            <Select
              className="aw-status-afterwork"
              label={t('agentStatus.afterWork')}
              options={afterWorkOptions}
              selectedKey={
                afterWork.state === 'BREAK' ? `BREAK:${afterWork.reasonCode ?? ''}` : 'AVAILABLE'
              }
              isDisabled={pending}
              onSelectionChange={(key) => {
                const choice = keyChoice(String(key));
                onAfterWork(
                  choice.state === 'BREAK'
                    ? choice.reasonCode
                      ? { state: 'BREAK', reasonCode: choice.reasonCode }
                      : { state: 'BREAK' }
                    : { state: 'AVAILABLE' },
                );
              }}
            />
          ) : null}
        </>
      ) : (
        <>
          <span className={`aw-gate-dot aw-gate-dot-${state.toLowerCase()}`} aria-hidden="true" />
          <Select
            className="aw-status-current"
            aria-label={t('agentStatus.selectorLabel')}
            options={options}
            selectedKey={
              state === 'BREAK'
                ? `BREAK:${reasonCode ?? ''}`
                : choiceKey({ state: state === 'AVAILABLE' ? 'AVAILABLE' : 'OFFLINE' })
            }
            isDisabled={pending}
            onSelectionChange={(key) => onChange(keyChoice(String(key)))}
          />
          {elapsed ? (
            <span
              className="aw-status-elapsed"
              aria-label={t('agentStatus.elapsedLabel', { time: elapsed })}
            >
              {elapsed}
            </span>
          ) : null}
          {onEndWork ? (
            <Button
              size="sm"
              variant="ghost"
              className="aw-status-end"
              isDisabled={pending || endingWork}
              onPress={onEndWork}
            >
              {t(endingWork ? 'agentStatus.endingWork' : 'agentStatus.endWork')}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}

export function SupervisorNotice({
  name,
  state,
  reasonLabel,
  note,
  since,
  onAcknowledge,
}: {
  name: string | null | undefined;
  state: 'OFFLINE' | 'AVAILABLE' | 'RESERVED' | 'BUSY' | 'ACW' | 'BREAK';
  reasonLabel?: string;
  note: string | null | undefined;
  since: string | null | undefined;
  onAcknowledge: () => void;
}) {
  const { t, i18n } = useTranslation('workspace');
  const time = since
    ? new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit' }).format(
        new Date(since),
      )
    : '';
  return (
    <div className="aw-supervisor-notice" role="status">
      <span>
        {t('agentStatus.supervisor.changed', {
          name: name ?? t('agentStatus.supervisor.someone'),
          time,
          state: reasonLabel
            ? t('agentStatus.notReadyWith', { reason: reasonLabel })
            : t(
                `agentStatus.state.${state === 'AVAILABLE' ? 'AVAILABLE' : state === 'BREAK' ? 'BREAK' : 'OFFLINE'}`,
              ),
        })}
        {note ? <> · {t('agentStatus.supervisor.note', { note })}</> : null}
      </span>
      <Button size="sm" onPress={onAcknowledge}>
        {t('agentStatus.supervisor.acknowledge')}
      </Button>
    </div>
  );
}

/** A notice goes away with the button that was pressed; the keyboard goes on from the status it was about. */
export function focusStatusAfterNotice() {
  window.requestAnimationFrame(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>('.aw-status-select button')?.focus();
  });
}

/** #1325 the system set the Agent Not Ready: say why, and let them take work again from here */
export function SystemNotice({
  reason,
  since,
  pending,
  onReady,
  onOpenReadiness,
}: {
  reason: 'MISSED_OFFERS' | 'WORK_CLOSED';
  since: string | null | undefined;
  pending: boolean;
  /** absent when the state is not chosen on this page: the button then leads to where it is */
  onReady?: () => void;
  onOpenReadiness: () => void;
}) {
  const { t, i18n } = useTranslation('workspace');
  const time = since
    ? new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit' }).format(
        new Date(since),
      )
    : '';
  return (
    <div className="aw-supervisor-notice" role="status">
      <span>{t(`agentStatus.system.${reason}.notice`, { time })}</span>
      <Button size="sm" isDisabled={pending} onPress={onReady ?? onOpenReadiness}>
        {t(onReady ? 'agentStatus.system.ready' : 'agentStatus.openReadiness')}
      </Button>
    </div>
  );
}

/**
 * #1158 U2 (v3): the bottom of the menu when the status is not chosen here (device hub / external control):
 * the state the server holds, with its dot and time, and the way to where availability is set
 */
export function StatusSummary({
  state,
  label,
  since,
  onOpen,
  actionLabel,
  noAction = false,
}: {
  state: string;
  label: string;
  since: string | null | undefined;
  onOpen: () => void;
  /** #1158 U3: what the button says when it leads somewhere other than the readiness panel */
  actionLabel?: string;
  /** #1158 U3: no button (already where it would lead) */
  noAction?: boolean;
}) {
  const { t } = useTranslation('workspace');
  const elapsed = useElapsed(since);
  const dotTone = state.toLowerCase();
  const summary = elapsed ? `${label} · ${elapsed}` : label;
  return (
    <div className="aw-status-select">
      <span className="aw-status-fold" title={summary}>
        <span className={`aw-gate-dot aw-gate-dot-${dotTone}`} aria-hidden="true" />
        <span className="aw-visually-hidden">{summary}</span>
      </span>
      <span className={`aw-chip aw-status-system aw-status-${dotTone}`} role="status">
        <span className={`aw-gate-dot aw-gate-dot-${dotTone}`} aria-hidden="true" />
        {label}
        {elapsed ? <span className="aw-status-elapsed"> · {elapsed}</span> : null}
      </span>
      {noAction ? null : (
        <Button size="sm" variant="ghost" className="aw-status-open" onPress={onOpen}>
          {actionLabel ?? t('agentStatus.openReadiness')}
        </Button>
      )}
    </div>
  );
}
