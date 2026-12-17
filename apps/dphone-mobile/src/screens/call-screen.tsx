/**
 * Full-screen incoming call and call in progress (#1113). Answering, declining, muting and hanging up go through the
 * device client like before; the keypad sends DTMF on the SIP session (SIP INFO, see `sip-transport.ts`).
 */
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, findNodeHandle, Pressable, ScrollView, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { CallContext } from '../call-context';
import { formatDuration, type CallPeer } from '../../../../packages/device-protocol/src/call-log';
import { CallDetails } from './call-details';
import { signal } from '../palette';
import { Icon, type IconName } from '../ui/icons';
import { Avatar, font, initials, usePalette } from '../ui/kit';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;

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
          maxFontSizeMultiplier={1.5}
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
  /** what the Agent's work says about this call; undefined until known */
  context?: CallContext;
  muted: boolean;
  notice?: string;
  /** #1187: Keycloak ended the sign-in during this call; the call goes on and the sign-in page follows it */
  signInEnded?: boolean;
  onAccept(): void;
  onDecline(): void;
  onHangUp(): void;
  onMute(): void;
  /** this phone holds the work session: the wrap-up follows here, not in Workspace */
  wrapupHere?: boolean;
  /**
   * a call on the Phone line (#1112): this phone is not selected for customer work, so the call is the user's own
   * Phone number. It may ring on the user's other devices too, and it has no wrap-up.
   */
  phoneLine?: boolean;
  /** resolves false when the tone was not sent */
  onDtmf(tone: string): Promise<boolean>;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const elapsed = useElapsed(props.call === 'ACTIVE');
  const [keypad, setKeypad] = useState(false);
  const [tones, setTones] = useState('');
  const [dtmfFailed, setDtmfFailed] = useState(false);

  useEffect(() => {
    if (props.call !== 'ACTIVE') {
      setKeypad(false);
      setTones('');
      setDtmfFailed(false);
    }
  }, [props.call]);
  const peer = props.context?.peer ?? props.peer;
  const outbound = props.context?.outbound === true;
  const name = peer?.name || peer?.number || t('phone.unknownCaller');
  const number = peer?.name ? peer.number : undefined;
  const nameRef = useRef<ComponentRef<typeof Text>>(null);

  // the call screen replaces the whole app: TalkBack does not read a live region that just appeared, so say who is
  // calling (again once the customer is known); focus moves to the caller only when ringing starts
  useEffect(() => {
    if (props.call !== 'RINGING') return;
    AccessibilityInfo.announceForAccessibility(
      t(outbound ? 'call.outboundTo' : 'call.incomingFrom', { name }),
    );
  }, [props.call, name, outbound]);
  useEffect(() => {
    if (props.call !== 'RINGING') return;
    const node = nameRef.current ? findNodeHandle(nameRef.current) : null;
    if (node) AccessibilityInfo.setAccessibilityFocus(node);
  }, [props.call]);

  const header = (
    <View style={{ alignItems: 'center', gap: 10 }}>
      {/* only the call state is a live region: a timer in it would be read out every second */}
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Text
          accessibilityLiveRegion="polite"
          style={{ fontSize: font.md - 1, fontWeight: '600', color: c.accent }}
        >
          {props.call === 'ACTIVE'
            ? t('call.ACTIVE')
            : outbound
              ? t('call.outbound')
              : t('call.incoming')}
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
          text={peer?.name ? initials(peer.name) : undefined}
          icon="phone"
          size={108}
          background={signal.caller}
        />
      ) : null}
      <Text
        ref={nameRef}
        accessibilityRole="header"
        numberOfLines={2}
        maxFontSizeMultiplier={1.5}
        style={{ fontSize: font.display, fontWeight: '600', color: c.text, textAlign: 'center' }}
      >
        {name}
      </Text>
      {number ? (
        <Text style={{ fontSize: font.lg, color: c.muted, letterSpacing: 0.5 }}>{number}</Text>
      ) : null}
      {props.context && !keypad ? <CallDetails context={props.context} /> : null}
    </View>
  );

  // the app announces it: TalkBack does not read a live region that just appeared
  const signInNote = props.signInEnded ? (
    <Text
      style={{
        fontSize: font.md - 1,
        fontWeight: '500',
        color: c.warning,
        textAlign: 'center',
      }}
    >
      {t('call.signInEnded')}
    </Text>
  ) : null;

  const notice = props.notice ?? (dtmfFailed ? t('call.dtmfFailed') : undefined);

  if (props.call === 'RINGING') {
    return (
      <View style={{ flex: 1, paddingBottom: 56, paddingHorizontal: 24 }}>
        {/* the caller scrolls with large text; the answer buttons always stay on screen */}
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingTop: 72, paddingBottom: 16 }}
        >
          {header}
        </ScrollView>
        <View style={{ gap: 24 }}>
          {signInNote}
          <Text style={{ fontSize: font.base, color: c.muted, textAlign: 'center' }}>
            {props.phoneLine
              ? t('call.phoneLineHint')
              : outbound
                ? t('call.outboundHint')
                : t('call.answerAnywhere')}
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
    <View style={{ flex: 1, paddingBottom: 40, paddingHorizontal: 20 }}>
      {/* the caller and the controls scroll with large text; hang up always stays on screen */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'space-between',
          paddingTop: 64,
          gap: 24,
        }}
      >
        {header}
        {keypad ? (
          <View style={{ gap: 12 }}>
            {/* the digits typed so far; read on demand, not announced on every press */}
            <Text
              accessibilityLabel={t('call.tonesSent', { tones: tones || '-' })}
              style={{
                minHeight: 30,
                fontSize: font.xl,
                letterSpacing: 4,
                color: c.text,
                textAlign: 'center',
              }}
            >
              {tones}
            </Text>
            <View
              style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 12 }}
            >
              {KEYS.map((key) => (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityLabel={key}
                  onPress={async () => {
                    const ok = await props.onDtmf(key);
                    setDtmfFailed(!ok);
                    if (ok) setTones((value) => (value + key).slice(-16));
                  }}
                  style={({ pressed }) => ({
                    width: '29%',
                    height: 56,
                    borderRadius: 28,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: pressed ? c.tabPill : c.surface2,
                  })}
                >
                  <Text style={{ fontSize: 24, fontWeight: '500', color: c.text }}>{key}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : (
          <View style={{ flexDirection: 'row', justifyContent: 'space-around' }}>
            <RoundButton
              label={t('call.muteSwitch')}
              caption={t('call.mute')}
              icon={props.muted ? 'micOff' : 'mic'}
              switchState={props.muted}
              background={props.muted ? c.onBg : c.surface2}
              color={props.muted ? c.onFg : c.text}
              onPress={props.onMute}
            />
            <RoundButton
              label={t('call.keypad')}
              caption={t('call.keypad')}
              icon="keypad"
              background={c.surface2}
              color={c.text}
              onPress={() => setKeypad(true)}
            />
          </View>
        )}
      </ScrollView>
      <View style={{ alignItems: 'center', gap: 14, paddingTop: 12 }}>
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
        {signInNote}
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
          {keypad ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setKeypad(false)}
              style={{
                minHeight: 48,
                minWidth: 72,
                justifyContent: 'center',
                alignItems: 'center',
              }}
            >
              <Text style={{ fontSize: font.md, fontWeight: '600', color: c.accent }}>
                {t('call.hideKeypad')}
              </Text>
            </Pressable>
          ) : null}
          <RoundButton
            label={t('call.hangup')}
            caption={t('call.hangup')}
            icon="hangup"
            background={signal.decline}
            color={signal.onSignal}
            size={80}
            onPress={props.onHangUp}
          />
          {keypad ? <View style={{ minWidth: 72 }} /> : null}
        </View>
        {props.phoneLine ? null : (
          <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
            {!props.wrapupHere
              ? t('call.wrapupInWorkspace')
              : props.signInEnded
                ? t('call.wrapupHereAfterSignIn')
                : t('call.wrapupHere')}
          </Text>
        )}
      </View>
    </View>
  );
}
