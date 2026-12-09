/**
 * Scheduling and moving a callback on the phone (#1115). A new one is made from the wrap-up of the call (the server
 * takes it only for work the Agent holds, with a customer linked); moving is from the Work tab. The day and the time
 * are picked with Android's own dialogs.
 */
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import { useTranslation } from 'react-i18next';
import {
  MAX_AHEAD_MS,
  rescheduleFrom,
  slotIn,
  slotProblem,
  tomorrowMorning,
  withClock,
} from '../callback-time';
import { CALLBACK_NOTE_MAX, type Callback, type CallbackOptions } from '../tasks-api';
import type { ActionError, Tasks } from '../use-tasks';
import { Button, Card, font, usePalette } from '../ui/kit';

export function useClock() {
  const { i18n } = useTranslation();
  const locale = i18n.language === 'th' ? 'th-TH' : 'en-GB';
  return {
    time: (at: string | Date) =>
      new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
    day: (at: string | Date) =>
      new Date(at).toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short' }),
    when: (at: string | Date) =>
      new Date(at).toLocaleString(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      }),
  };
}

function Sheet(props: { title: string; onClose(): void; children: ReactNode; footer: ReactNode }) {
  const { t } = useTranslation();
  const c = usePalette();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  // the only text field is the last one: bring it above the keyboard
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () =>
      setTimeout(() => scroll.current?.scrollToEnd(), 100),
    );
    return () => shown.remove();
  }, []);
  return (
    <Modal visible transparent animationType="slide" onRequestClose={props.onClose}>
      <KeyboardAvoidingView
        behavior="padding"
        style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' }}
      >
        <View
          accessibilityViewIsModal
          style={{
            maxHeight: '90%',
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
              {props.title}
            </Text>
            <Button variant="ghost" label={t('work.dismiss')} onPress={props.onClose} />
          </View>
          <ScrollView
            ref={scroll}
            style={{ flexShrink: 1 }}
            contentContainerStyle={{ gap: 12 }}
            keyboardShouldPersistTaps="handled"
          >
            {props.children}
          </ScrollView>
          {props.footer}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function Problem(props: { text: string | undefined }) {
  const c = usePalette();
  // TalkBack does not read a message that just appeared, so say it
  useEffect(() => {
    if (props.text) AccessibilityInfo.announceForAccessibility(props.text);
  }, [props.text]);
  return props.text ? (
    <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.danger }}>{props.text}</Text>
  ) : null;
}

function WhenPicker(props: { value: Date; disabled: boolean; onChange(next: Date): void }) {
  const { t } = useTranslation();
  const c = usePalette();
  const clock = useClock();
  const { value, disabled, onChange } = props;
  // the native dialogs outlive this screen: an incoming call must not ring behind one
  useEffect(
    () => () => {
      void DateTimePickerAndroid.dismiss('date');
      void DateTimePickerAndroid.dismiss('time');
    },
    [],
  );
  const pick = (mode: 'date' | 'time') => {
    const now = Date.now();
    DateTimePickerAndroid.open({
      value,
      mode,
      is24Hour: true,
      positiveButton: { label: t('work.schedule.ok') },
      negativeButton: { label: t('settings.confirmCancel') },
      ...(mode === 'date'
        ? { minimumDate: new Date(now), maximumDate: new Date(now + MAX_AHEAD_MS) }
        : {}),
      onChange: (event, picked) => {
        if (event.type !== 'set' || !picked) return;
        onChange(mode === 'date' ? withClock(picked, value) : withClock(value, picked));
      },
    });
  };
  const quick = [
    { key: 'in30', at: () => slotIn(30, new Date()) },
    { key: 'in60', at: () => slotIn(60, new Date()) },
    { key: 'tomorrow', at: () => tomorrowMorning(new Date()) },
  ] as const;
  return (
    <Card>
      <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>
        {t('work.schedule.when')}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {quick.map((item) => (
          <Button
            key={item.key}
            label={t(`work.schedule.${item.key}`)}
            disabled={disabled}
            onPress={() => onChange(item.at())}
          />
        ))}
      </View>
      <Button
        block
        label={clock.day(value)}
        name={t('work.schedule.day', { day: clock.day(value) })}
        hint={t('work.schedule.pickHint')}
        disabled={disabled}
        onPress={() => pick('date')}
      />
      <Button
        block
        label={clock.time(value)}
        name={t('work.schedule.time', { time: clock.time(value) })}
        hint={t('work.schedule.pickHint')}
        disabled={disabled}
        onPress={() => pick('time')}
      />
    </Card>
  );
}

export function RescheduleSheet(props: {
  item: Callback;
  name: string;
  tasks: Tasks;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const { item, tasks } = props;
  const [at, setAt] = useState(() => rescheduleFrom(item.requestedFor, new Date()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const save = async () => {
    const problem = slotProblem(at, new Date());
    if (problem) return setError(t(`work.schedule.${problem}`));
    setSaving(true);
    setError(undefined);
    const failure = await tasks.rescheduleCallback(item, at.toISOString());
    setSaving(false);
    if (failure) setError(t(`work.error.${failure}`));
    else props.onClose();
  };
  return (
    <Sheet
      title={t('work.moveTitle', { name: props.name })}
      // while saving it stays, so a refusal is seen
      onClose={() => {
        if (!saving) props.onClose();
      }}
      footer={
        <>
          <Problem text={error} />
          <Button
            variant="primary"
            block
            disabled={saving}
            label={saving ? t('work.schedule.saving') : t('work.moveSave')}
            onPress={() => void save()}
          />
        </>
      }
    >
      <WhenPicker
        value={at}
        disabled={saving}
        onChange={(next) => {
          setError(undefined);
          setAt(next);
        }}
      />
    </Sheet>
  );
}

/** asking again gives the same answer */
const NO_RETRY: readonly ActionError[] = ['contactRequired', 'workEnded', 'notAllowed'];

type Load =
  | { status: 'loading' }
  | { status: 'ready'; options: CallbackOptions }
  | { status: 'failed'; error: ActionError };

function ScheduleSheet(props: {
  interactionId: string;
  /** the number just talked to: called back unless the Agent picks another */
  caller: string | null;
  tasks: Tasks;
  onClose(): void;
  onScheduled(at: Date): void;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const { interactionId } = props;
  const { callbackOptions, scheduleCallback } = props.tasks;
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState<string>();
  const [at, setAt] = useState(() => slotIn(60, new Date()));
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    setLoad({ status: 'loading' });
    void callbackOptions(interactionId).then((result) => {
      if (!active) return;
      setLoad(
        result.ok
          ? { status: 'ready', options: result.options }
          : { status: 'failed', error: result.error },
      );
    });
    return () => {
      active = false;
    };
  }, [callbackOptions, interactionId, attempt]);

  const options = load.status === 'ready' ? load.options : undefined;
  const numbers = options?.numbers.filter((number) => number.dialable) ?? [];
  const chosen =
    numbers.find((number) => number.identityId === picked) ??
    numbers.find((number) => number.value !== null && number.value === props.caller) ??
    numbers[0];
  const label = (number: { value: string | null }, index: number) =>
    number.value ?? t('work.numberHidden', { n: index + 1 });
  const blocked = !options
    ? undefined
    : options.exists
      ? t('work.error.exists')
      : !options.hasQueue
        ? t('work.error.noVoiceQueue')
        : numbers.length === 0
          ? t('work.schedule.noNumber')
          : undefined;

  const save = async () => {
    if (!chosen) return;
    const problem = slotProblem(at, new Date());
    if (problem) return setError(t(`work.schedule.${problem}`));
    setSaving(true);
    setError(undefined);
    const failure = await scheduleCallback({
      interactionId,
      identityId: chosen.identityId,
      requestedFor: at.toISOString(),
      note,
    });
    setSaving(false);
    if (failure) setError(t(`work.error.${failure}`));
    else props.onScheduled(at);
  };

  return (
    <Sheet
      title={t('work.schedule.title')}
      // while saving it stays, so a refusal is seen
      onClose={() => {
        if (!saving) props.onClose();
      }}
      footer={
        options && !blocked ? (
          <>
            <Problem text={error} />
            <Button
              variant="primary"
              block
              disabled={saving}
              label={saving ? t('work.schedule.saving') : t('work.schedule.save')}
              onPress={() => void save()}
            />
          </>
        ) : load.status === 'failed' && !NO_RETRY.includes(load.error) ? (
          <Button block label={t('work.retry')} onPress={() => setAttempt((value) => value + 1)} />
        ) : null
      }
    >
      {load.status === 'loading' ? (
        <Text style={{ fontSize: font.md - 1, color: c.muted }}>{t('work.schedule.loading')}</Text>
      ) : null}
      <Problem
        text={load.status === 'failed' ? t(`work.error.${load.error}`) : (blocked ?? undefined)}
      />
      {options && !blocked ? (
        <>
          <Card>
            <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>
              {options.customerVisible
                ? (options.contactName ?? t('work.customerNoName'))
                : t('work.customerHidden')}
            </Text>
            {numbers.length > 1 ? (
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel={t('work.number')}
                style={{ gap: 8 }}
              >
                {numbers.map((number, index) => (
                  <Button
                    key={number.identityId}
                    block
                    label={`${number.identityId === chosen?.identityId ? '✓ ' : ''}${label(number, index)}`}
                    name={label(number, index)}
                    selected={number.identityId === chosen?.identityId}
                    disabled={saving}
                    onPress={() => setPicked(number.identityId)}
                  />
                ))}
              </View>
            ) : (
              <Text style={{ fontSize: font.md, color: c.muted }}>
                {chosen ? label(chosen, 0) : null}
              </Text>
            )}
          </Card>
          <WhenPicker
            value={at}
            disabled={saving}
            onChange={(next) => {
              setError(undefined);
              setAt(next);
            }}
          />
          <Card>
            <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>
              {t('work.schedule.note')}
            </Text>
            <TextInput
              accessibilityLabel={t('work.schedule.note')}
              multiline
              editable={!saving}
              maxLength={CALLBACK_NOTE_MAX}
              value={note}
              onChangeText={setNote}
              style={{
                minHeight: 80,
                padding: 12,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: c.line,
                backgroundColor: c.bg,
                color: c.text,
                fontSize: font.md,
                textAlignVertical: 'top',
              }}
            />
          </Card>
        </>
      ) : null}
    </Sheet>
  );
}

/** the callback part of the wrap-up: one button, then what was scheduled */
export function WrapupCallback(props: {
  interactionId: string;
  caller: string | null;
  tasks: Tasks;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const clock = useClock();
  const [open, setOpen] = useState(false);
  const [scheduled, setScheduled] = useState<Date>();
  return (
    <Card>
      <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>
        {t('work.schedule.title')}
      </Text>
      <Text style={{ fontSize: font.md - 1, lineHeight: 22, color: c.muted }}>
        {scheduled
          ? t('work.schedule.done', { when: clock.when(scheduled) })
          : t('work.schedule.body')}
      </Text>
      {scheduled ? null : (
        <Button label={t('work.schedule.open')} block onPress={() => setOpen(true)} />
      )}
      {open ? (
        <ScheduleSheet
          interactionId={props.interactionId}
          caller={props.caller}
          tasks={props.tasks}
          onClose={() => setOpen(false)}
          onScheduled={(at) => {
            setOpen(false);
            setScheduled(at);
            AccessibilityInfo.announceForAccessibility(
              t('work.schedule.done', { when: clock.when(at) }),
            );
          }}
        />
      ) : null}
    </Card>
  );
}
