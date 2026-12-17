/**
 * The work card on Home (#1115): whether this phone takes work, who else holds it, and the Agent's state with a sheet
 * to change it. Moving work here and stopping are confirmed first.
 */
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import type { AgentState } from '../agent-api';
import { Icon } from '../ui/icons';
import { Button, Card, Dot, font, TOUCH, usePalette, type Tone } from '../ui/kit';
import type { StateChange, Work } from '../use-work';

export function stateTone(state: AgentState | undefined): Tone {
  if (state === 'AVAILABLE') return 'ok';
  if (state === 'BREAK') return 'warn';
  if (state === 'RESERVED' || state === 'BUSY' || state === 'ACW') return 'bad';
  return 'idle';
}

function useStateLabel() {
  const { t, i18n } = useTranslation();
  return (work: Work) => {
    const snapshot = work.snapshot;
    if (!snapshot) return t('shift.checking');
    if (snapshot.state === 'BREAK' && snapshot.reasonCode) {
      const reason = work.reasons.find((item) => item.code === snapshot.reasonCode);
      // reasons not loaded yet: say "not ready" rather than show the raw code
      if (!reason) return t('shift.states.BREAK');
      return t('shift.stateWithReason', {
        reason: i18n.language === 'th' ? reason.labelTh : reason.labelEn,
      });
    }
    if (snapshot.systemReason) return t(`shift.system.${snapshot.systemReason}.state`);
    return t(`shift.states.${snapshot.state}`);
  };
}

const ERROR_CODES = [
  'VOICE_DEVICE_NOT_READY',
  'AGENT_SIP_NOT_READY',
  'WORK_SESSION_BUSY',
  'WORK_SESSION_CHANGED',
  'NOT_READY_REASON_INACTIVE',
  'VOICE_DEVICE_BUSY',
  'DEVICE_OFFLINE',
  'VOICE_DEVICE_CHANGED',
  'STOP_FAILED',
] as const;

/** the message key of a server code; codes without their own text share one */
export function errorKey(code: string) {
  const known = ERROR_CODES.find((item) => item === code);
  return `shift.errors.${known ?? 'default'}` as const;
}

function StatusSheet(props: { work: Work; onClose(): void }) {
  const { t, i18n } = useTranslation();
  const c = usePalette();
  const { work } = props;
  const current = work.snapshot;
  // the sheet closes once the server took the change; on an error it stays open with the reason
  const change = (next: StateChange) =>
    void work.setState(next).then((ok) => {
      if (ok) props.onClose();
    });
  const options: { key: string; label: string; tone: Tone; selected: boolean; pick(): void }[] = [
    {
      key: 'AVAILABLE',
      label: t('shift.states.AVAILABLE'),
      tone: 'ok',
      selected: current?.state === 'AVAILABLE',
      pick: () => change({ state: 'AVAILABLE' }),
    },
    ...work.reasons.map((reason) => ({
      key: reason.code,
      label: t('shift.stateWithReason', {
        reason: i18n.language === 'th' ? reason.labelTh : reason.labelEn,
      }),
      tone: 'warn' as Tone,
      selected: current?.state === 'BREAK' && current.reasonCode === reason.code,
      pick: () => change({ state: 'BREAK', reasonCode: reason.code }),
    })),
    {
      key: 'OFFLINE',
      label: t('shift.states.OFFLINE'),
      tone: 'idle',
      selected: current?.state === 'OFFLINE',
      pick: () => change({ state: 'OFFLINE' }),
    },
  ];
  return (
    <Modal visible transparent animationType="slide" onRequestClose={props.onClose}>
      <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' }}>
        <View
          accessibilityViewIsModal
          style={{
            maxHeight: '80%',
            padding: 20,
            paddingBottom: 32,
            gap: 12,
            borderTopLeftRadius: 28,
            borderTopRightRadius: 28,
            backgroundColor: c.sheet,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Text
              accessibilityRole="header"
              style={{ flex: 1, fontSize: font.xl - 2, fontWeight: '700', color: c.text }}
            >
              {t('shift.stateSheet')}
            </Text>
            {work.pending ? (
              <ActivityIndicator color={c.accent} accessibilityLabel={t('shift.changing')} />
            ) : null}
            <Button variant="ghost" label={t('shift.done')} onPress={props.onClose} />
          </View>
          <ScrollView>
            <Card padded={false}>
              <View accessibilityRole="radiogroup" accessibilityLabel={t('shift.stateSheet')}>
                {options.map((option, index) => (
                  <Pressable
                    key={option.key}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: option.selected, disabled: work.pending }}
                    disabled={work.pending}
                    onPress={option.pick}
                    style={({ pressed }) => ({
                      minHeight: 56,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 12,
                      paddingHorizontal: 16,
                      borderBottomWidth: index === options.length - 1 ? 0 : 1,
                      borderBottomColor: c.line,
                      backgroundColor: pressed || option.selected ? c.surface2 : 'transparent',
                    })}
                  >
                    <Dot tone={option.tone} size={12} />
                    <Text style={{ flex: 1, fontSize: font.md, color: c.text }}>
                      {option.label}
                    </Text>
                    {option.selected ? <Icon name="check" color={c.accent} /> : null}
                  </Pressable>
                ))}
              </View>
            </Card>
          </ScrollView>
          {work.error ? (
            <Text
              accessibilityLiveRegion="assertive"
              style={{ fontSize: font.md - 1, color: c.danger }}
            >
              {t(errorKey(work.error))}
            </Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

export function WorkCard(props: { work: Work }) {
  const { t } = useTranslation();
  const c = usePalette();
  const label = useStateLabel();
  const [sheet, setSheet] = useState(false);
  const { work } = props;
  const lease = work.lease;
  // with large system text "change" goes under the state so Thai words are not cut
  const stacked = useWindowDimensions().fontScale >= 1.5;

  const confirm = (title: string, body: string, action: string, run: () => void) =>
    Alert.alert(title, body, [
      { text: t('settings.confirmCancel'), style: 'cancel' },
      { text: action, onPress: run },
    ]);

  if (lease.phase === 'held') {
    const inCall = work.snapshot?.interaction !== null && work.snapshot?.interaction !== undefined;
    return (
      <Card>
        <Text style={{ fontSize: font.sm, fontWeight: '600', color: c.muted }}>
          {t('shift.working')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t('shift.stateSheet')}: ${label(work)}`}
          accessibilityHint={t('shift.changeState')}
          onPress={() => setSheet(true)}
          style={({ pressed }) => ({
            minHeight: TOUCH,
            flexDirection: stacked ? 'column' : 'row',
            alignItems: stacked ? 'flex-start' : 'center',
            gap: stacked ? 4 : 12,
            opacity: pressed ? 0.8 : 1,
          })}
        >
          <View
            style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flex: stacked ? 0 : 1 }}
          >
            <Dot tone={stateTone(work.snapshot?.state)} size={14} />
            <Text style={{ flexShrink: 1, fontSize: font.lg, fontWeight: '600', color: c.text }}>
              {label(work)}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Text style={{ fontSize: font.md - 1, fontWeight: '600', color: c.accent }}>
              {t('shift.changeState')}
            </Text>
            <Icon name="chevron" color={c.accent} size={18} />
          </View>
        </Pressable>
        {work.snapshot?.systemReason ? (
          <Text
            accessibilityLiveRegion="polite"
            style={{ fontSize: font.base, lineHeight: 21, color: c.warning }}
          >
            {t(`shift.system.${work.snapshot.systemReason}.notice`)}
          </Text>
        ) : null}
        {work.error && !sheet ? (
          <Text
            accessibilityLiveRegion="assertive"
            style={{ fontSize: font.base, color: c.danger }}
          >
            {t(errorKey(work.error))}
          </Text>
        ) : null}
        {inCall ? (
          <Text style={{ fontSize: font.base, color: c.muted }}>{t('shift.stopBusy')}</Text>
        ) : null}
        <Button
          variant="ghost"
          label={t('shift.stopWork')}
          hint={inCall ? t('shift.stopBusy') : undefined}
          disabled={inCall}
          onPress={() =>
            confirm(t('shift.stopWork'), t('shift.stopConfirm'), t('shift.stopWork'), () => {
              void work.stop();
            })
          }
        />
        {sheet ? <StatusSheet work={work} onClose={() => setSheet(false)} /> : null}
      </Card>
    );
  }

  if (lease.phase === 'standby') {
    const holder = lease.holder;
    const place = holder ? t(`shift.places.${holder.surface}`) : '';
    return (
      <Card>
        <Text
          accessibilityRole="header"
          style={{ fontSize: font.lg, fontWeight: '600', color: c.text }}
        >
          {work.holderIsThisPhone
            ? t('shift.leftHere')
            : holder
              ? t('shift.heldElsewhere', { place })
              : t('shift.notStarted')}
        </Text>
        {lease.loss ? (
          <Text
            accessibilityLiveRegion="polite"
            // stopping here was the Agent's own action: not a warning
            style={{ fontSize: font.base, color: lease.loss === 'released' ? c.muted : c.warning }}
          >
            {t(`shift.loss.${lease.loss}`)}
          </Text>
        ) : null}
        {lease.rejection ? (
          <Text
            accessibilityLiveRegion="assertive"
            style={{ fontSize: font.base, color: c.danger }}
          >
            {t(`shift.rejection.${lease.rejection}`)}
          </Text>
        ) : null}
        <Text style={{ fontSize: font.base, lineHeight: 21, color: c.muted }}>
          {work.holderIsThisPhone
            ? t('shift.leftHereBody')
            : holder
              ? holder.busy
                ? t('shift.moveBusy')
                : t('shift.moveBody', { place })
              : t('shift.notStartedBody')}
        </Text>
        {work.holderIsThisPhone && holder && !holder.busy ? (
          // the lease is this phone's own: carry on without asking to move it
          <Button variant="primary" label={t('shift.resume')} onPress={work.moveHere} />
        ) : holder ? (
          <Button
            variant="primary"
            label={t('shift.moveHere')}
            disabled={holder.busy}
            onPress={() =>
              confirm(
                t('shift.moveHere'),
                t('shift.moveConfirm', { place }),
                t('shift.moveHere'),
                work.moveHere,
              )
            }
          />
        ) : (
          <Button variant="primary" label={t('shift.start')} onPress={work.start} />
        )}
      </Card>
    );
  }

  return <WorkCardChecking failed={lease.phase === 'error'} />;
}

/** The work card while the server has not answered yet: it holds the card's place so nothing jumps */
export function WorkCardChecking(props: { failed?: boolean }) {
  const { t } = useTranslation();
  const c = usePalette();
  return (
    <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      {props.failed ? null : <ActivityIndicator color={c.accent} />}
      <Text
        accessibilityLiveRegion="polite"
        style={{
          flex: 1,
          fontSize: font.md - 1,
          color: props.failed ? c.danger : c.muted,
        }}
      >
        {props.failed ? t('shift.error') : t('shift.checking')}
      </Text>
    </Card>
  );
}
