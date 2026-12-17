/**
 * Home tab (#1113): whether this phone can take calls now, today's calls on this phone and the device checks with
 * their fix buttons. The Agent's Workspace status (ready / not ready) is changed in Workspace in this round.
 */
import { Linking, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { DeviceSnapshot } from '../../../../packages/device-protocol/src/client';
import {
  formatDuration,
  todayStats,
  type CallRecord,
} from '../../../../packages/device-protocol/src/call-log';
import { readiness } from '../readiness';
import { Button, Card, Dot, font, SectionTitle, usePalette, type Tone } from '../ui/kit';

export interface DeviceActions {
  signInAgain(): void;
  retry(): void;
  allowMicrophone(): void;
}

function StatusLine(props: {
  label: string;
  text: string;
  tone: Tone;
  last?: boolean;
  children?: React.ReactNode;
}) {
  const c = usePalette();
  return (
    <View
      style={{
        gap: 8,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: props.last ? 0 : 1,
        borderBottomColor: c.line,
      }}
    >
      {/* one stop for label and value; the fix buttons stay separate stops for TalkBack */}
      <View
        accessible
        accessibilityLabel={`${props.label}: ${props.text}`}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
      >
        <Dot tone={props.tone} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: font.md - 1, color: c.text }}>{props.label}</Text>
          <Text style={{ fontSize: font.sm, color: c.muted }}>{props.text}</Text>
        </View>
      </View>
      {props.children}
    </View>
  );
}

export function HomeTab(props: {
  /** this phone holds the work session: the Agent's state is on the work card above */
  workingHere?: boolean;
  /** an Agent can take customer work here; a Phone-only user (#1112) has the Phone line alone */
  agent: boolean;
  /** known not to be an Agent: the Phone line is all this phone can have */
  phoneOnly?: boolean;
  /** #1112: a Phone call push can wake this phone, so the app need not stay open for Phone calls */
  wakeable?: boolean;
  snapshot: DeviceSnapshot;
  deviceLabel: string;
  log: readonly CallRecord[];
  actions: DeviceActions;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const { snapshot, actions } = props;
  const state = readiness(snapshot);
  // a Phone-only user is never selected for customer work: what is missing is the line itself
  const noLine =
    !state.ready &&
    props.phoneOnly === true &&
    snapshot.connection === 'ONLINE' &&
    snapshot.phoneLine === false;
  const reason = state.ready
    ? undefined
    : noLine
      ? 'home.noPhoneLine'
      : !props.agent && state.reason === 'attach.notAttached'
        ? `sip.${snapshot.sip}`
        : state.reason;
  const stats = todayStats(props.log, Date.now());

  const connectionTone: Tone =
    snapshot.connection === 'ONLINE' ? 'ok' : snapshot.connection === 'STOPPED' ? 'bad' : 'warn';
  const sipTone: Tone =
    snapshot.sip === 'REGISTERED'
      ? 'ok'
      : snapshot.sip === 'FAILED'
        ? 'bad'
        : snapshot.sip === 'REGISTERING'
          ? 'warn'
          : 'idle';
  const micTone: Tone =
    snapshot.microphone === 'READY' ? 'ok' : snapshot.microphone === 'UNKNOWN' ? 'idle' : 'bad';
  // the hero dot says how serious the one thing in the way is, in the same colour as its own line
  const heroTone: Tone =
    connectionTone === 'bad' ||
    micTone === 'bad' ||
    noLine ||
    (sipTone === 'bad' && reason?.startsWith('sip.'))
      ? 'bad'
      : 'warn';

  // with push a Phone-only user need not keep the app open; customer work still does
  const footer = props.wakeable
    ? props.agent
      ? t('app.keepOpenWake')
      : undefined
    : t('app.keepOpen');
  return (
    <>
      <View
        accessible
        accessibilityLiveRegion="polite"
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 14,
          padding: 18,
          borderRadius: 20,
          backgroundColor: state.ready ? c.readyBg : c.surface,
        }}
      >
        <Dot tone={state.ready ? 'ok' : heroTone} size={14} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            style={{
              fontSize: font.xl - 2,
              fontWeight: '600',
              color: state.ready ? c.readyFg : c.text,
            }}
          >
            {state.ready
              ? state.phoneLine
                ? t('home.phoneLine')
                : t('home.ready')
              : t('home.notReady')}
          </Text>
          <Text style={{ fontSize: font.base, color: state.ready ? c.readyFg : c.muted }}>
            {state.ready
              ? state.phoneLine
                ? props.agent
                  ? t(props.wakeable ? 'home.phoneLineWakeHint' : 'home.phoneLineHint')
                  : t(props.wakeable ? 'home.phoneLineWakeHintOnly' : 'home.phoneLineHintOnly')
                : props.workingHere
                  ? t('home.readyHintHere')
                  : t('home.readyHint')
              : t(reason as 'attach.notAttached', { label: props.deviceLabel })}
          </Text>
        </View>
      </View>

      <SectionTitle>{t('home.today')}</SectionTitle>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        {[
          { value: String(stats.answered), label: t('home.answered'), color: c.text },
          { value: formatDuration(stats.averageSeconds), label: t('home.average'), color: c.text },
          {
            value: String(stats.missed),
            label: t('home.missed'),
            color: stats.missed ? c.danger : c.text,
          },
        ].map((item) => (
          <View
            key={item.label}
            accessible
            accessibilityLabel={`${item.label}: ${item.value}`}
            style={{
              flex: 1,
              gap: 2,
              paddingVertical: 14,
              paddingHorizontal: 12,
              borderRadius: 16,
              backgroundColor: c.surface,
            }}
          >
            <Text style={{ fontSize: font.xl, fontWeight: '700', color: item.color }}>
              {item.value}
            </Text>
            <Text maxFontSizeMultiplier={1.3} style={{ fontSize: font.sm, color: c.muted }}>
              {item.label}
            </Text>
          </View>
        ))}
      </View>

      <SectionTitle>{t('home.device')}</SectionTitle>
      <Card padded={false}>
        <StatusLine
          label={t('connection.label')}
          tone={connectionTone}
          text={
            snapshot.connection === 'STOPPED' && snapshot.stopReason
              ? t(`connection.stop.${snapshot.stopReason}`)
              : t(`connection.${snapshot.connection}`)
          }
        >
          {snapshot.connection === 'STOPPED' ? (
            snapshot.stopReason === 'AUTH' || snapshot.stopReason === 'SIGNED_OUT' ? (
              <Button label={t('connection.signInAgain')} onPress={actions.signInAgain} />
            ) : snapshot.stopReason === 'REVOKED' ? (
              <Button label={t('connection.registerAgain')} onPress={actions.retry} />
            ) : snapshot.stopReason === 'REPLACED' || snapshot.stopReason === 'DEVICE_LIMIT' ? (
              <Button label={t('connection.retry')} onPress={actions.retry} />
            ) : null
          ) : null}
        </StatusLine>
        {props.agent ? (
          <StatusLine
            label={t('attach.label')}
            tone={snapshot.attached || (state.ready && state.phoneLine) ? 'ok' : 'warn'}
            text={
              snapshot.attached
                ? t('attach.attached')
                : state.ready && state.phoneLine
                  ? t('attach.phoneLine')
                  : t('attach.notAttached', { label: props.deviceLabel })
            }
          />
        ) : null}
        <StatusLine label={t('sip.label')} tone={sipTone} text={t(`sip.${snapshot.sip}`)} />
        <StatusLine
          label={t('mic.label')}
          tone={micTone}
          text={t(`mic.${snapshot.microphone}`)}
          last
        >
          {snapshot.microphone === 'DENIED' ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Button label={t('mic.allow')} onPress={actions.allowMicrophone} />
              <Button
                variant="ghost"
                label={t('mic.openSettings')}
                onPress={() => void Linking.openSettings()}
              />
            </View>
          ) : null}
        </StatusLine>
      </Card>
      {footer ? (
        <Text style={{ fontSize: font.sm, lineHeight: 20, color: c.muted, textAlign: 'center' }}>
          {footer}
        </Text>
      ) : null}
    </>
  );
}
