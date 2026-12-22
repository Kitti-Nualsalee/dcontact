import { useCallback, useEffect, useRef, useState, useId } from 'react';
import { useFormatters, useTranslation } from '@d-contact/i18n/react';
import { Button, Dialog, toastQueue } from '@d-contact/ui-react';
import { AgentApiError } from '../agent-api-error.js';
import {
  deviceCallActions,
  deviceListFull,
  deviceReadiness,
  type DeviceReadiness,
  type VoiceDevice,
  type VoiceDeviceAction,
  type VoiceDeviceApi,
  type VoiceDeviceList,
} from './device-api.js';
import { MobileSetupDialog } from './mobile-setup-dialog.js';
import type { MobileSetup } from './mobile-setup.js';
import './device-hub.css';

const POLL_MS = 10_000;

/** server codes that have their own message; anything else shows the generic one */
const KNOWN_ERRORS = [
  'VOICE_DEVICE_BUSY',
  'VOICE_DEVICE_CHANGED',
  'DEVICE_OFFLINE',
  'DEVICE_UNKNOWN',
  'DEVICE_NOT_ATTACHED',
  'WORK_SESSION_CHANGED',
  'INTERACTION_NOT_RINGING',
  'INTERACTION_NOT_ACTIVE',
] as const;
/** device refusal reasons that have their own message */
const KNOWN_REFUSALS = ['NO_RINGING_CALL', 'NO_CALL'] as const;

type Problem =
  | { kind: 'error'; code: (typeof KNOWN_ERRORS)[number] | 'GENERIC' }
  | { kind: 'refused'; reason: (typeof KNOWN_REFUSALS)[number] | 'GENERIC' }
  | { kind: 'noAck' };

function errorProblem(error: unknown): Problem {
  const code = error instanceof AgentApiError ? error.code : '';
  return {
    kind: 'error',
    code: (KNOWN_ERRORS as readonly string[]).includes(code)
      ? (code as (typeof KNOWN_ERRORS)[number])
      : 'GENERIC',
  };
}

export interface DeviceHubPanelProps {
  api: VoiceDeviceApi | undefined;
  leaseId: string | undefined;
  /** the session is ready and this Workspace owns the work */
  enabled: boolean;
  interaction:
    | { id: string; state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP'; clickToCall?: boolean }
    | null
    | undefined;
  /** bumps when the Hub says the devices changed */
  revision: number;
  /** the readiness of the attached device, for the status strip */
  onReadiness?: (readiness: DeviceReadiness) => void;
  /** #1108 shows the QR to set up D-Phone on a phone; omitted when the Workspace cannot build it */
  mobileSetup?: MobileSetup;
  /** #1158 U3 (v3 shell): say why switching is closed while work is in hand */
  explainSwitch?: boolean;
  /** #1158 U3: inside the softphone dialog — no card frame or heading of its own */
  bare?: boolean;
  /** #1340 C1 (embed): while work is in hand the device list folds to the device in use, so the call buttons stay in view */
  compact?: boolean;
}

/**
 * #1100 (ADR-039) Softphone control over the Device Hub: the Agent's D-Phone devices, which one holds the audio,
 * and call commands for the current work. Call state still comes from the server snapshot.
 */
export function DeviceHubPanel({
  api,
  leaseId,
  enabled,
  interaction,
  revision,
  onReadiness,
  mobileSetup,
  explainSwitch = false,
  bare = false,
  compact = false,
}: DeviceHubPanelProps) {
  const { t } = useTranslation('dphone');
  const format = useFormatters();
  const [list, setList] = useState<VoiceDeviceList | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [revoking, setRevoking] = useState<VoiceDevice>();
  const [showMobile, setShowMobile] = useState(false);
  const generation = useRef(0);
  const [showAll, setShowAll] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const focusAfterAccept = useRef(false);

  const refresh = useCallback(async () => {
    if (!api) return;
    const current = ++generation.current;
    try {
      const next = await api.list();
      if (current !== generation.current) return;
      setList(next);
      setLoadFailed(false);
    } catch {
      // keep the last list on screen; the error shows above it
      if (current === generation.current) setLoadFailed(true);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh, revision, leaseId]);

  // keeps polling while paused too, so a failed load retries as the message says
  useEffect(() => {
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const attached = list?.devices.find((device) => device.attached);
  const readiness = deviceReadiness(attached);
  useEffect(() => {
    onReadiness?.(readiness.state);
  }, [onReadiness, readiness.state]);

  const actions = deviceCallActions(interaction, attached);
  const canChange = Boolean(enabled && leaseId && !interaction && !pending);
  const muted = Boolean(attached?.status?.muted);
  // #1359: once the Agent's own leg of an own dial is up there is nothing to answer or decline
  const answerable = !interaction?.clickToCall || actions.accept || actions.reject;
  const muteAfterAnswer = Boolean(
    interaction?.clickToCall && !actions.mute && attached?.status?.call !== 'ACTIVE',
  );
  const muteReason = useId();
  const foldList = compact && Boolean(interaction);

  // after answering, the answer button turns off: keep the keyboard on the call, at hang up
  useEffect(() => {
    // an own dial can be hung up while its own leg rings, so the end of "answer" is what says it was answered
    if (!focusAfterAccept.current || pending || actions.accept || !actions.hangup) return;
    focusAfterAccept.current = false;
    controls.current?.querySelector<HTMLButtonElement>('[data-action="hangup"]')?.focus();
  }, [actions.accept, actions.hangup, pending]);

  const run = async (work: () => Promise<Problem | undefined>) => {
    setPending(true);
    setProblem(undefined);
    try {
      setProblem(await work());
    } catch (error) {
      setProblem(errorProblem(error));
    } finally {
      setPending(false);
      void refresh();
    }
  };
  const done = (
    kind: 'attached' | 'released' | 'revoked' | 'endedByServer' | VoiceDeviceAction,
  ) => {
    // in the embed the call status card already shows what the device did
    const callAction = ['accept', 'reject', 'hangup', 'mute', 'unmute'].includes(kind);
    if (compact && callAction) return undefined;
    toastQueue.add({ title: t(`deviceHub.toast.${kind}`), tone: 'success' }, { timeout: 4000 });
    return undefined;
  };

  const use = (device: VoiceDevice) =>
    run(async () => {
      await api!.attach(leaseId!, device.deviceId, list?.attachedDeviceId ?? null);
      return done('attached');
    });
  const release = () =>
    run(async () => {
      await api!.detach(leaseId!, list!.attachedDeviceId!);
      return done('released');
    });
  const revoke = (device: VoiceDevice) =>
    run(async () => {
      await api!.revoke(device.deviceId);
      return done('revoked');
    });
  const command = (action: VoiceDeviceAction) =>
    run(async () => {
      const result = await api!.command(leaseId!, {
        commandId: crypto.randomUUID(),
        action,
        interactionId: interaction!.id,
      });
      if (result.outcome === 'APPLIED') {
        if (action === 'accept') focusAfterAccept.current = true;
        return done(action);
      }
      if (result.outcome === 'ENDED_BY_SERVER') return done('endedByServer');
      if (result.outcome === 'NO_ACK') return { kind: 'noAck' };
      return {
        kind: 'refused',
        reason: (KNOWN_REFUSALS as readonly string[]).includes(result.reason ?? '')
          ? (result.reason as (typeof KNOWN_REFUSALS)[number])
          : 'GENERIC',
      };
    });

  return (
    <article
      className={bare ? 'aw-hub-bare' : 'aw-panel'}
      aria-label={t('deviceHub.title')}
      aria-busy={pending}
    >
      <div className="aw-panel-heading">
        {bare ? null : <h2>{t('deviceHub.title')}</h2>}
        <span
          className={`aw-chip ${readiness.state === 'READY' ? 'aw-chip-success' : 'aw-chip-warning'}`}
        >
          {t(`deviceHub.readiness.${readiness.state}`)}
        </span>
      </div>
      {loadFailed ? (
        <div className="aw-hub-device-problem" role="alert">
          <p className="aw-note">{t('deviceHub.loadFailed')}</p>
          <Button size="sm" onPress={() => void refresh()}>
            {t('deviceHub.retry')}
          </Button>
        </div>
      ) : null}
      {list === null ? (
        <p className="aw-note">{t('deviceHub.disabled')}</p>
      ) : list === undefined ? (
        loadFailed ? null : (
          <div className="aw-hub-device-skeleton" aria-label={t('deviceHub.loading')} />
        )
      ) : (
        <>
          <p className="aw-copy">{t('deviceHub.description')}</p>
          {!enabled ? <p className="aw-note">{t('deviceHub.paused')}</p> : null}
          {explainSwitch && enabled && interaction && attached ? (
            <p className="aw-note">{t('deviceHub.switchAfterWork')}</p>
          ) : null}
          {attached && readiness.reason ? (
            <p className="aw-note" role="status">
              {t(`deviceHub.reason.${readiness.reason}`)}
            </p>
          ) : null}
          {deviceListFull(list) ? (
            <p className="aw-note" role="status">
              {t('deviceHub.full', { limit: list.deviceLimit })}
            </p>
          ) : null}
          {interaction &&
          !attached &&
          interaction.state === 'ASSIGNED' &&
          !interaction.clickToCall ? (
            <p className="aw-note" role="status">
              {t('deviceHub.noDeviceForCall')}
            </p>
          ) : null}
          {foldList && attached ? (
            <div className="aw-hub-device-fold">
              <p className="aw-hub-device-name">
                {t('deviceHub.foldedDevice', { label: attached.label })}
              </p>
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={showAll}
                onPress={() => setShowAll((value) => !value)}
              >
                {t(showAll ? 'deviceHub.embedHideDevices' : 'deviceHub.embedShowDevices')}
              </Button>
            </div>
          ) : null}
          {list.devices.length === 0 ? (
            <p className="aw-note">{t('deviceHub.empty')}</p>
          ) : foldList && attached && !showAll ? null : (
            <ul className="aw-hub-device-list" aria-label={t('deviceHub.listLabel')}>
              {list.devices.map((device) => (
                <li
                  key={device.deviceId}
                  className={`aw-hub-device${device.attached ? ' aw-hub-device-attached' : ''}`}
                >
                  <div className="aw-hub-device-head">
                    <p className="aw-hub-device-name">{device.label}</p>
                    <span className="aw-chip aw-chip-neutral">
                      {t(`deviceHub.kind.${device.kind}`)}
                    </span>
                    <span
                      className={`aw-chip ${device.online ? 'aw-chip-success' : 'aw-chip-neutral'}`}
                    >
                      {t(device.online ? 'deviceHub.online' : 'deviceHub.offline')}
                    </span>
                    {device.attached ? (
                      <span className="aw-chip aw-chip-success">{t('deviceHub.attached')}</span>
                    ) : null}
                  </div>
                  {device.status ? (
                    <p className="aw-hub-device-meta">
                      {t('deviceHub.statusLine', {
                        sip: t(`deviceHub.sip.${device.status.sip}`),
                        microphone: t(`deviceHub.microphone.${device.status.microphone}`),
                        call: t(`deviceHub.call.${device.status.call}`),
                      })}
                    </p>
                  ) : null}
                  {device.online ? null : (
                    <p className="aw-hub-device-meta">
                      {t('deviceHub.lastSeen', { when: format.dateTime(device.lastSeenAt) })}
                    </p>
                  )}
                  <div className="aw-hub-device-actions">
                    {device.attached ? (
                      <Button isDisabled={!canChange} onPress={() => void release()}>
                        {t('deviceHub.release')}
                      </Button>
                    ) : (
                      <>
                        <Button
                          variant="primary"
                          isDisabled={!canChange || !device.online}
                          onPress={() => void use(device)}
                        >
                          {t(list.attachedDeviceId ? 'deviceHub.switch' : 'deviceHub.use')}
                        </Button>
                        <Button
                          variant="ghost"
                          isDisabled={pending}
                          onPress={() => setRevoking(device)}
                        >
                          {t('deviceHub.revoke')}
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {interaction && interaction.state !== 'WRAPUP' ? (
            <div
              ref={controls}
              className="aw-actions"
              role="group"
              aria-label={t('deviceHub.callControls')}
            >
              {answerable ? (
                <>
                  <Button
                    variant="primary"
                    isDisabled={!enabled || pending || !actions.accept}
                    onPress={() => void command('accept')}
                  >
                    {t('deviceHub.accept')}
                  </Button>
                  <Button
                    isDisabled={!enabled || pending || !actions.reject}
                    onPress={() => void command('reject')}
                  >
                    {t('deviceHub.reject')}
                  </Button>
                </>
              ) : null}
              <Button
                variant="danger"
                data-action="hangup"
                isDisabled={!enabled || pending || !actions.hangup}
                onPress={() => void command('hangup')}
              >
                {t('deviceHub.hangup')}
              </Button>
              <Button
                aria-pressed={muted}
                isDisabled={!enabled || pending || !actions.mute}
                aria-describedby={muteAfterAnswer ? muteReason : undefined}
                onPress={() => void command(muted ? 'unmute' : 'mute')}
              >
                {t('deviceHub.mute')}
              </Button>
            </div>
          ) : null}
          {muteAfterAnswer ? (
            <p id={muteReason} className="aw-note">
              {t('deviceHub.muteAfterAnswer')}
            </p>
          ) : null}
        </>
      )}
      {problem ? (
        <p role="alert" className="aw-note">
          {problem.kind === 'error'
            ? t(`deviceHub.error.${problem.code}`)
            : problem.kind === 'noAck'
              ? t('deviceHub.outcome.NO_ACK')
              : t(`deviceHub.refusal.${problem.reason}`)}
        </p>
      ) : null}
      <Dialog
        isOpen={revoking !== undefined}
        onOpenChange={(open) => {
          if (!open) setRevoking(undefined);
        }}
        role="alertdialog"
        describedBy="device-hub-revoke-body"
        title={t('deviceHub.revokeTitle', { label: revoking?.label ?? '' })}
        footer={(close) => (
          <>
            <Button variant="ghost" onPress={close}>
              {t('deviceHub.cancel')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                const device = revoking;
                close();
                if (device) void revoke(device);
              }}
            >
              {t('deviceHub.revokeConfirm')}
            </Button>
          </>
        )}
      >
        <p id="device-hub-revoke-body">{t('deviceHub.revokeBody')}</p>
      </Dialog>
      {/* a modal over live work would get in the way: setting up a phone waits until the call is done */}
      {mobileSetup && list && !interaction ? (
        <>
          <div className="aw-hub-mobile-entry">
            <Button variant="ghost" onPress={() => setShowMobile(true)}>
              {t('deviceHub.mobile.open')}
            </Button>
          </div>
          <MobileSetupDialog setup={mobileSetup} isOpen={showMobile} onOpenChange={setShowMobile} />
        </>
      ) : null}
    </article>
  );
}
