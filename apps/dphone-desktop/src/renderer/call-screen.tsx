/** Incoming call and call in progress: the caller, round icon buttons, the keypad and the audio devices. */
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@d-contact/ui-react';
import { formatDuration, type CallPeer } from '@d-contact/device-protocol/call-log';
import type { FlowDataItem } from '@d-contact/device-protocol/call-work';
import type { AppSettings } from '../shared/bridge';
import { callLabelKey } from './call-label';
import { AudioDevices } from './audio-devices';
import { Icon, type IconName } from './icons';
import type { Device } from './use-device';

const KEYS = [
  ['1', ''],
  ['2', 'ABC'],
  ['3', 'DEF'],
  ['4', 'GHI'],
  ['5', 'JKL'],
  ['6', 'MNO'],
  ['7', 'PQRS'],
  ['8', 'TUV'],
  ['9', 'WXYZ'],
  ['*', ''],
  ['0', '+'],
  ['#', ''],
] as const;

function RoundButton(props: {
  icon: IconName;
  caption: string;
  kind?: 'accept' | 'decline';
  pressed?: boolean;
  expanded?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onPress(): void;
}) {
  return (
    <button
      type="button"
      ref={props.buttonRef}
      className="dpd-round"
      data-kind={props.kind}
      aria-pressed={props.pressed}
      aria-expanded={props.expanded}
      onClick={props.onPress}
    >
      <span className="dpd-round-face">
        <Icon name={props.icon} size={28} />
      </span>
      <span>{props.caption}</span>
    </button>
  );
}

function useElapsed(active: boolean): number {
  const [startedAt, setStartedAt] = useState<number>();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) {
      setStartedAt(undefined);
      return;
    }
    setStartedAt(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
}

function Keypad(props: { onTone(tone: string): boolean }) {
  const { t } = useTranslation();
  const [tones, setTones] = useState('');
  const [failed, setFailed] = useState(false);
  const press = (key: string) => {
    const ok = props.onTone(key);
    setFailed(!ok);
    if (ok) setTones((value) => (value + key).slice(-16));
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (/^[0-9*#]$/.test(event.key)) press(event.key);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="dpd-keypad">
      <output className="dpd-tones" aria-label={t('call.tones')} aria-live="off">
        {tones}
      </output>
      <div className="dpd-keys">
        {KEYS.map(([key, letters]) => (
          <button type="button" key={key} aria-label={key} onClick={() => press(key)}>
            <span>{key}</span>
            <small aria-hidden="true">{letters}</small>
          </button>
        ))}
      </div>
      {failed ? (
        <p className="dpd-error" role="alert">
          {t('call.dtmfFailed')}
        </p>
      ) : null}
    </div>
  );
}

/** #1248: what the customer told the voice flow before the call reached the Agent */
function FlowData(props: { items: readonly FlowDataItem[] }) {
  const { t } = useTranslation();
  const title = useId();
  return (
    <section className="dpd-flow" aria-labelledby={title}>
      <h2 id={title}>{t('call.flowData')}</h2>
      <dl>
        {props.items.map((item) => (
          <div key={item.key}>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function CallScreen(props: {
  device: Device;
  call: 'RINGING' | 'ACTIVE';
  muted: boolean;
  peer: CallPeer | undefined;
  /** #1359: of an own dial, whether the customer answered; undefined when this app cannot know */
  connected?: boolean | undefined;
  signInEnded: boolean;
  flowData: readonly FlowDataItem[];
  /** #1340 (B1): why the CRM page of this call was not opened, when the Agent should know */
  crmNotice?: 'NO_IDENTIFIER' | 'FAILED' | undefined;
  settings: AppSettings;
}) {
  const { t } = useTranslation();
  const { device, call, peer } = props;
  const [panel, setPanel] = useState<'keypad' | 'audio'>();
  // an own dial is talking only once the customer answered: no talk timer before that, or when it cannot be known
  const talking = call === 'ACTIVE' && (!peer?.outgoing || props.connected === true);
  const elapsed = useElapsed(talking);
  const callLabel = callLabelKey(call, peer?.outgoing === true, props.connected);
  const name = peer?.name || peer?.number || t('call.unknown');
  const number = peer?.name ? peer.number : undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  const mute = useRef<HTMLButtonElement>(null);
  // not on Answer: a Space meant for something else must not take the call
  useEffect(() => {
    if (call === 'RINGING') heading.current?.focus();
    else mute.current?.focus();
  }, [call]);
  const toggle = (value: 'keypad' | 'audio') =>
    setPanel((current) => (current === value ? undefined : value));
  const noticeText = device.notice && t(`call.failed.${device.notice}`, { defaultValue: '' });

  let body: ReactNode = null;
  if (call === 'ACTIVE' && panel === 'keypad') body = <Keypad onTone={device.sendTone} />;
  if (call === 'ACTIVE' && panel === 'audio')
    body = (
      <div className="dpd-call-panel">
        <AudioDevices settings={props.settings} />
      </div>
    );

  return (
    <main className="dpd-call" data-call={call} data-panel={call === 'ACTIVE' ? panel : undefined}>
      <div className="dpd-call-body">
        <div className="dpd-caller">
          <p className="dpd-call-state">
            {/* announced by the live region in app.tsx; the timer stays out of it */}
            <span>{t(callLabel)}</span>
            {talking ? (
              <span className="dpd-timer" role="timer">
                {formatDuration(elapsed)}
              </span>
            ) : null}
          </p>
          <span className="dpd-avatar">
            <Icon name="person" size={44} />
          </span>
          <h1 ref={heading} tabIndex={-1} title={name}>
            {name}
          </h1>
          {number ? <p className="dpd-number">{number}</p> : null}
          {props.flowData.length && !body ? <FlowData items={props.flowData} /> : null}
        </div>

        {body}
      </div>

      <div className="dpd-call-notes">
        {props.signInEnded ? (
          <p className="dpd-muted-note" role="status">
            {t('call.signInEnded')}
          </p>
        ) : null}
        {props.crmNotice ? (
          <p className="dpd-muted-note" role="status">
            {t(`call.crm.${props.crmNotice}`)}
          </p>
        ) : null}
        {call === 'ACTIVE' && props.muted ? (
          <p className="dpd-muted-note" role="status">
            {t('call.mutedNote')}
          </p>
        ) : null}
        {device.audioBlocked && call === 'ACTIVE' ? (
          <div className="dpd-inline-alert" role="alert">
            <p>{t('call.audioBlocked')}</p>
            <Button size="sm" onPress={device.playAudio}>
              {t('call.enableAudio')}
            </Button>
          </div>
        ) : null}
        {device.notice ? (
          <p className="dpd-error" role="alert">
            {noticeText || t('call.failed.SIP_FAILED')}
          </p>
        ) : null}
      </div>

      {call === 'RINGING' ? (
        <div className="dpd-call-actions">
          <RoundButton
            icon="hangup"
            kind="decline"
            caption={t('call.decline')}
            onPress={() => void device.run('decline')}
          />
          <RoundButton
            icon="phone"
            kind="accept"
            caption={t('call.accept')}
            onPress={() => void device.run('accept')}
          />
        </div>
      ) : (
        <>
          <div className="dpd-call-actions">
            <RoundButton
              icon={props.muted ? 'micOff' : 'mic'}
              buttonRef={mute}
              caption={t('call.mute')}
              pressed={props.muted}
              onPress={() => void device.run('mute')}
            />
            <RoundButton
              icon="keypad"
              caption={t('call.keypad')}
              expanded={panel === 'keypad'}
              onPress={() => toggle('keypad')}
            />
            <RoundButton
              icon="speaker"
              caption={t('call.audio')}
              expanded={panel === 'audio'}
              onPress={() => toggle('audio')}
            />
          </div>
          <div className="dpd-call-actions">
            <RoundButton
              icon="hangup"
              kind="decline"
              caption={t('call.hangup')}
              onPress={() => void device.run('hangup')}
            />
          </div>
        </>
      )}
    </main>
  );
}
