import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import { AgentApiError } from '../agent-api-error.js';
import {
  deviceCallActions,
  deviceReady,
  type VoiceDevice,
  type VoiceDeviceAction,
  type VoiceDeviceApi,
  type VoiceDeviceCommandResult,
  type VoiceDeviceList,
} from './device-api.js';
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

type Message =
  | { kind: 'error'; code: (typeof KNOWN_ERRORS)[number] | 'GENERIC' }
  | { kind: 'result'; outcome: VoiceDeviceCommandResult['outcome']; reason?: string };

function errorMessage(error: unknown): Message {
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
  interaction: { id: string; state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP' } | null | undefined;
  /** bumps when the Hub says the devices changed */
  revision: number;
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
}: DeviceHubPanelProps) {
  const { t } = useTranslation('dphone');
  const [list, setList] = useState<VoiceDeviceList | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<Message>();
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!api) return;
    const current = ++generation.current;
    try {
      const next = await api.list();
      if (current !== generation.current) return;
      setList(next);
      setLoadFailed(false);
    } catch {
      if (current === generation.current) setLoadFailed(true);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh, revision, leaseId]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, refresh]);

  const attached = list?.devices.find((device) => device.attached);
  const actions = deviceCallActions(interaction, attached);
  const canChange = Boolean(enabled && leaseId && !interaction && !pending);

  const run = async (work: () => Promise<Message | undefined>) => {
    setPending(true);
    setMessage(undefined);
    try {
      setMessage(await work());
    } catch (error) {
      setMessage(errorMessage(error));
    } finally {
      setPending(false);
      void refresh();
    }
  };

  const use = (device: VoiceDevice) =>
    run(async () => {
      await api!.attach(leaseId!, device.deviceId, list?.attachedDeviceId ?? null);
      return undefined;
    });
  const release = () =>
    run(async () => {
      await api!.detach(leaseId!, list!.attachedDeviceId!);
      return undefined;
    });
  const revoke = (device: VoiceDevice) =>
    run(async () => {
      await api!.revoke(device.deviceId);
      return undefined;
    });
  const command = (action: VoiceDeviceAction) =>
    run(async () => {
      const result = await api!.command(leaseId!, {
        commandId: crypto.randomUUID(),
        action,
        interactionId: interaction!.id,
      });
      return { kind: 'result', outcome: result.outcome, reason: result.reason };
    });

  const readiness = !attached ? 'NONE' : deviceReady(attached) ? 'READY' : 'NOT_READY';

  return (
    <article className="aw-panel" aria-label={t('deviceHub.title')} aria-busy={pending}>
      <div className="aw-panel-heading">
        <h2>{t('deviceHub.title')}</h2>
        <span
          className={`aw-chip ${readiness === 'READY' ? 'aw-chip-success' : 'aw-chip-warning'}`}
        >
          {t(`deviceHub.readiness.${readiness}`)}
        </span>
      </div>
      {list === null ? (
        <p className="aw-note">{t('deviceHub.disabled')}</p>
      ) : loadFailed ? (
        <p className="aw-note" role="alert">
          {t('deviceHub.loadFailed')}
        </p>
      ) : list === undefined ? (
        <p className="aw-copy">{t('deviceHub.loading')}</p>
      ) : (
        <>
          <p className="aw-copy">{t('deviceHub.description')}</p>
          {!enabled ? <p className="aw-note">{t('deviceHub.paused')}</p> : null}
          {list.devices.length === 0 ? (
            <p className="aw-note">{t('deviceHub.empty')}</p>
          ) : (
            <ul className="aw-device-list" aria-label={t('deviceHub.listLabel')}>
              {list.devices.map((device) => (
                <li
                  key={device.deviceId}
                  className={`aw-device${device.attached ? ' aw-device-attached' : ''}`}
                >
                  <div className="aw-device-head">
                    <p className="aw-device-name">{device.label}</p>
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
                    <p className="aw-device-meta">
                      {t('deviceHub.statusLine', {
                        sip: t(`deviceHub.sip.${device.status.sip}`),
                        microphone: t(`deviceHub.microphone.${device.status.microphone}`),
                        call: t(`deviceHub.call.${device.status.call}`),
                      })}
                    </p>
                  ) : null}
                  <div className="aw-device-actions">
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
                        <Button isDisabled={pending} onPress={() => void revoke(device)}>
                          {t('deviceHub.revoke')}
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {interaction ? (
            <div className="aw-actions" role="group" aria-label={t('deviceHub.callControls')}>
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
              <Button
                isDisabled={!enabled || pending || !actions.hangup}
                onPress={() => void command('hangup')}
              >
                {t('deviceHub.hangup')}
              </Button>
              <Button
                isDisabled={!enabled || pending || !actions.mute}
                onPress={() => void command(attached?.status?.muted ? 'unmute' : 'mute')}
              >
                {t(attached?.status?.muted ? 'deviceHub.unmute' : 'deviceHub.mute')}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <p role="status" aria-live="polite" className="aw-device-meta">
        {message?.kind === 'result'
          ? t(`deviceHub.outcome.${message.outcome}`, { reason: message.reason ?? '' })
          : null}
      </p>
      {message?.kind === 'error' ? (
        <p role="alert" className="aw-note">
          {t(`deviceHub.error.${message.code}`)}
        </p>
      ) : null}
    </article>
  );
}
