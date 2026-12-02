/**
 * Full-screen incoming call and call in progress (#1113). Answering, declining, muting and hanging up go through the
 * device client like before. There is no keypad yet: react-native-webrtc has no RTP DTMF sender and the telephony
 * profile does not accept SIP INFO DTMF (#1113).
 */
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { formatDuration, type CallPeer } from '../call-log';
import { signal } from '../palette';
import { Icon, type IconName } from '../ui/icons';
import { Avatar, font, initials, usePalette } from '../ui/kit';

function RoundButton(props: {
  label: string;
  icon: IconName;
  background: string;
  color: string;
  size?: number;
  onPress(): void;
  switchState?: boolean;
  caption?: string;
}) {
  const c = usePalette();
  const size = props.size ?? 72;
  return (
    <View style={{ alignItems: 'center', gap: 8, minWidth: 88 }}>
      <Pressable
        accessibilityRole={props.switchState === undefined ? 'button' : 'switch'}
        accessibilityLabel={props.label}
        accessibilityState={
          props.switchState === undefined ? undefined : { checked: props.switchState }
        }
        onPress={props.onPress}
        style={({ pressed }) => ({
          width: size,
          height: size,
          borderRadius: size / 2,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: props.background,
          opacity: pressed ? 0.8 : 1,
        })}
      >
        <Icon name={props.icon} size={size * 0.4} color={props.color} strokeWidth={2} />
      </Pressable>
      {props.caption ? (
        <Text
          importantForAccessibility="no"
          style={{ fontSize: font.base, color: c.text, textAlign: 'center' }}
        >
          {props.caption}
        </Text>
      ) : null}
    </View>
  );
}

function useElapsed(running: boolean): number {
  const [started, setStarted] = useState<number>();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) {
      setStarted(undefined);
      return;
    }
    setStarted(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return started ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
}

export function CallScreen(props: {
  call: 'RINGING' | 'ACTIVE';
  peer?: CallPeer;
  muted: boolean;
  notice?: string;
  onAccept(): void;
  onDecline(): void;
  onHangUp(): void;
  onMute(): void;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const elapsed = useElapsed(props.call === 'ACTIVE');
  const name = props.peer?.name || props.peer?.number || t('phone.unknownCaller');
  const number = props.peer?.name ? props.peer.number : undefined;

  const header = (
    <View style={{ alignItems: 'center', gap: 10 }}>
      {/* only the call state is a live region: a timer in it would be read out every second */}
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Text
          accessibilityLiveRegion="polite"
          style={{ fontSize: font.md - 1, fontWeight: '600', color: c.accent }}
        >
          {props.call === 'RINGING' ? t('call.incoming') : t('call.ACTIVE')}
        </Text>
        {props.call === 'ACTIVE' ? (
          <Text
            accessibilityLabel={t('call.elapsed', { time: formatDuration(elapsed) })}
            style={{ fontSize: font.md - 1, fontWeight: '600', color: c.accent }}
          >
            {` · ${formatDuration(elapsed)}`}
          </Text>
        ) : null}
      </View>
      {props.call === 'RINGING' ? (
        <Avatar
          text={props.peer?.name ? initials(props.peer.name) : undefined}
          icon="phone"
          size={108}
          background="#7c3aed"
        />
      ) : null}
      <Text
        accessibilityRole="header"
        style={{ fontSize: font.display, fontWeight: '600', color: c.text, textAlign: 'center' }}
      >
        {name}
      </Text>
      {number ? (
        <Text style={{ fontSize: font.lg, color: c.muted, letterSpacing: 0.5 }}>{number}</Text>
      ) : null}
    </View>
  );

  const notice = props.notice;

  if (props.call === 'RINGING') {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: 'space-between',
          paddingTop: 72,
          paddingBottom: 56,
          paddingHorizontal: 24,
        }}
      >
        {header}
        <View style={{ gap: 24 }}>
          <Text style={{ fontSize: font.base, color: c.muted, textAlign: 'center' }}>
            {t('call.answerAnywhere')}
          </Text>
          {notice ? (
            <Text
              accessibilityLiveRegion="assertive"
              style={{ fontSize: font.md, color: c.danger, textAlign: 'center' }}
            >
              {notice}
            </Text>
          ) : null}
          <View style={{ flexDirection: 'row', justifyContent: 'space-around' }}>
            <RoundButton
              label={t('call.decline')}
              caption={t('call.decline')}
              icon="hangup"
              background={signal.decline}
              color={signal.onSignal}
              size={76}
              onPress={props.onDecline}
            />
            <RoundButton
              label={t('call.accept')}
              caption={t('call.accept')}
              icon="phone"
              background={signal.accept}
              color={signal.onSignal}
              size={76}
              onPress={props.onAccept}
            />
          </View>
        </View>
      </View>
    );
  }

  return (
    <View
      style={{
        flex: 1,
        justifyContent: 'space-between',
        paddingTop: 64,
        paddingBottom: 40,
        paddingHorizontal: 20,
      }}
    >
      {header}
      <View style={{ flexDirection: 'row', justifyContent: 'center' }}>
        <RoundButton
          label={t('call.mute')}
          caption={t('call.mute')}
          icon={props.muted ? 'micOff' : 'mic'}
          switchState={props.muted}
          background={props.muted ? c.onBg : c.surface2}
          color={props.muted ? c.onFg : c.text}
          onPress={props.onMute}
        />
      </View>
      <View style={{ alignItems: 'center', gap: 14 }}>
        {props.muted ? (
          <Text
            accessibilityLiveRegion="polite"
            style={{
              fontSize: font.md - 1,
              fontWeight: '500',
              color: c.warning,
              textAlign: 'center',
            }}
          >
            {t('call.mutedNote')}
          </Text>
        ) : null}
        {notice ? (
          <Text
            accessibilityLiveRegion="assertive"
            style={{ fontSize: font.md, color: c.danger, textAlign: 'center' }}
          >
            {notice}
          </Text>
        ) : null}
        <View
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 28 }}
        >
          <RoundButton
            label={t('call.hangup')}
            icon="hangup"
            background={signal.decline}
            color={signal.onSignal}
            size={80}
            onPress={props.onHangUp}
          />
        </View>
        <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
          {t('call.wrapupInWorkspace')}
        </Text>
      </View>
    </View>
  );
}
