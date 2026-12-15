/**
 * Wrap-up after a call taken on the phone (#1115), as the call's queue asks: outcome and note (`VOICE_NOTE_V1`) or
 * outcome only (`LEGACY`), like Workspace. Until it is saved the server routes no new call to this Agent, so it
 * takes the whole screen.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  DISPOSITIONS,
  NOTE_MAX,
  wrapupNote,
  type Disposition,
  type DispositionChoices,
  type WrapupPolicy,
} from '../agent-api';
import { choiceForSubmit, choiceName, effectiveChoice, groupChoices } from '../dispositions';
import type { CallContext } from '../call-context';
import { CallDetails } from './call-details';
import { Button, Card, font, TOUCH, usePalette } from '../ui/kit';
import { errorKey } from './work-card';

/** how often a save at the end of the time limit is tried again */
const RETRY_MS = 15_000;

/** seconds left at which a screen reader hears the time */
const SPOKEN = [60, 30, 10];

const clock = (left: number) => `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;

export function WrapupScreen(props: {
  caller: string | null;
  context?: CallContext;
  policy: WrapupPolicy;
  pending: boolean;
  onSave(
    outcome: { disposition?: Disposition; dispositionId?: string },
    note: string,
    /** AM2.2: the queue's time limit passed */
    timedOut?: boolean,
  ): Promise<boolean>;
  /** the screen went away with a note that was not saved */
  onUnsaved?(note: string): void;
  /** AM3: the results of the queue; resolves null when the deployment has none, rejects when it cannot be read */
  loadChoices?(): Promise<DispositionChoices | null>;
  /** shown above save: a callback for this customer */
  callback?: ReactNode;
  /** the server code of the last failure */
  error?: string;
}) {
  const { t, i18n } = useTranslation();
  const c = usePalette();
  const [disposition, setDisposition] = useState<Disposition>();
  const [dispositionId, setDispositionId] = useState<string>();
  const [notOffered, setNotOffered] = useState(false);
  // a LEGACY queue has no choices: its outcome is the two fixed kinds and nothing is loaded
  const [choices, setChoices] = useState<'loading' | 'legacy' | 'error' | DispositionChoices>(
    props.policy === 'VOICE_NOTE_V1' && props.loadChoices ? 'loading' : 'legacy',
  );
  const { loadChoices } = props;
  const load = useCallback(() => {
    if (!loadChoices) return () => undefined;
    let current = true;
    loadChoices().then(
      (result) => current && setChoices(result ?? 'legacy'),
      () => current && setChoices('error'),
    );
    return () => {
      current = false;
    };
  }, [loadChoices]);
  useEffect(() => {
    if (props.policy !== 'VOICE_NOTE_V1') return;
    return load();
    // once per wrap-up: the screen is keyed by the interaction
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (props.error !== 'DISPOSITION_NOT_OFFERED') return;
    // disabled meanwhile: read the list again and ask again
    setDispositionId(undefined);
    setNotOffered(true);
    setChoices('loading');
    return load();
  }, [props.error, load]);
  useEffect(() => {
    // an Admin changed the limit meanwhile: read what is left
    return props.error === 'WRAPUP_LIMIT_NOT_REACHED' ? load() : undefined;
  }, [props.error, load]);
  const choiceSet = typeof choices === 'object' ? choices : undefined;
  // only a missing endpoint means the two fixed outcomes; a failed read blocks saving until it loads
  const outcome =
    choices === 'error'
      ? null
      : choiceSet
        ? choiceForSubmit(choiceSet, dispositionId)
        : disposition
          ? { disposition }
          : null;
  const shown = choiceSet ? effectiveChoice(choiceSet, dispositionId) : undefined;
  // AM2.2: the queue's note template; as it came, it is not a note yet
  const template = choiceSet?.noteTemplate;
  const [typed, setNote] = useState<string>();
  const note = typed ?? template ?? '';
  const unfilled = template !== undefined && note.trim() === template;
  const [failed, setFailed] = useState(false);
  const peer = props.context?.peer;
  const who = peer ? [peer.name, peer.number].filter(Boolean).join(' · ') : props.caller;
  const withNote = props.policy === 'VOICE_NOTE_V1';
  const valid = outcome !== null && (!withNote || (wrapupNote(note) !== undefined && !unfilled));
  const count = Array.from(note.trim()).length;

  const closesAt = choiceSet?.closesAt;
  const [now, setNow] = useState(() => Date.now());
  const left = closesAt === undefined ? undefined : Math.max(0, Math.ceil((closesAt - now) / 1000));
  const timeUp = left === 0;
  const mark = left === undefined ? undefined : SPOKEN.filter((seconds) => left <= seconds).at(-1);
  useEffect(() => {
    if (timeUp) AccessibilityInfo.announceForAccessibility(t('wrapup.timeUp'));
    else if (mark)
      AccessibilityInfo.announceForAccessibility(t('wrapup.timeSpoken', { count: mark }));
  }, [timeUp, mark, t]);
  useEffect(() => {
    if (closesAt === undefined || timeUp) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [closesAt, timeUp]);
  // what the Agent wrote and nothing has saved yet
  const written = withNote && !unfilled ? note.trim() : '';
  const unsaved = useRef('');
  useEffect(() => {
    unsaved.current = written;
  }, [written]);
  const reportUnsaved = useRef(props.onUnsaved);
  reportUnsaved.current = props.onUnsaved;
  const shownRef = useRef(true);
  const saving = useRef(false);
  // closed elsewhere, for example by the server while the phone was locked: the text is not lost
  const leave = () => {
    if (unsaved.current) reportUnsaved.current?.(unsaved.current);
  };
  const leaveNow = useRef(leave);
  leaveNow.current = leave;
  const save = async (timedOut = false) => {
    if (!outcome || props.pending || saving.current) return;
    saving.current = true;
    const saved = await props.onSave(
      outcome,
      // at the end of the time, as much as the server takes
      timedOut ? Array.from(written).slice(0, NOTE_MAX).join('').trim() : note,
      timedOut || undefined,
    );
    saving.current = false;
    // a saved wrap-up takes this screen away before the answer gets here
    if (saved) AccessibilityInfo.announceForAccessibility(t('wrapup.saved'));
    else if (!shownRef.current) leaveNow.current();
    if (shownRef.current) setFailed(!saved);
  };
  const saveNow = useRef(save);
  saveNow.current = save;
  useEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
      if (!saving.current) leaveNow.current();
    };
  }, []);
  useEffect(() => {
    if (!timeUp) return;
    // what is there is saved, and tried again while the server still waits for it
    void saveNow.current(true);
    const retry = setInterval(() => void saveNow.current(true), RETRY_MS);
    return () => clearInterval(retry);
  }, [timeUp]);

  return (
    <ScrollView
      contentContainerStyle={{ padding: 20, paddingTop: 40, gap: 16 }}
      keyboardShouldPersistTaps="handled"
    >
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: font.base, fontWeight: '600', color: c.accent }}>
          {t('wrapup.ended')}
        </Text>
        <Text
          accessibilityRole="header"
          style={{ fontSize: font.display - 2, fontWeight: '700', color: c.text }}
        >
          {t('wrapup.title')}
        </Text>
        {who ? <Text style={{ fontSize: font.md, color: c.muted }}>{who}</Text> : null}
        {props.context ? <CallDetails context={props.context} align="left" /> : null}
        {left !== undefined ? (
          <Text
            style={{
              fontSize: font.md,
              fontWeight: '600',
              fontVariant: ['tabular-nums'],
              color: left <= 30 ? c.danger : c.muted,
            }}
          >
            {timeUp
              ? t(failed ? 'wrapup.timeUpFailed' : 'wrapup.timeUp')
              : t('wrapup.timeLeft', {
                  time: clock(left),
                })}
          </Text>
        ) : null}
      </View>

      <Card>
        <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>
          {t('wrapup.outcome')}
        </Text>
        {choices === 'loading' ? (
          <Text accessibilityLiveRegion="polite" style={{ fontSize: font.md, color: c.muted }}>
            {t('wrapup.loadingChoices')}
          </Text>
        ) : choices === 'error' ? (
          <View style={{ gap: 8 }}>
            <Text
              accessibilityLiveRegion="assertive"
              style={{ fontSize: font.md, color: c.danger }}
            >
              {t('wrapup.loadChoicesFailed')}
            </Text>
            <Button
              label={t('wrapup.retry')}
              onPress={() => {
                setChoices('loading');
                load();
              }}
            />
          </View>
        ) : choiceSet ? (
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t('wrapup.outcome')}
            style={{ gap: 8 }}
          >
            {groupChoices(choiceSet).map((group) => (
              <View key={group.category ?? '-'} style={{ gap: 8 }}>
                {group.category ? (
                  <Text
                    accessibilityRole="header"
                    style={{ fontSize: font.base, fontWeight: '600', color: c.muted }}
                  >
                    {group.category}
                  </Text>
                ) : null}
                {group.items.map((item) => {
                  const selected = item.id === shown?.id;
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: props.pending }}
                      disabled={props.pending}
                      onPress={() => {
                        setDispositionId(item.id);
                        setNotOffered(false);
                      }}
                      style={{
                        minHeight: TOUCH,
                        justifyContent: 'center',
                        paddingHorizontal: 16,
                        borderRadius: 12,
                        borderWidth: 1,
                        borderColor: selected ? c.primaryBg : c.line,
                        backgroundColor: selected ? c.primaryBg : 'transparent',
                      }}
                    >
                      <Text style={{ fontSize: font.md, color: selected ? c.primaryFg : c.text }}>
                        {choiceName(item.name, i18n.language)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ))}
            {!choiceSet.required && choiceSet.defaultDispositionId && !dispositionId && shown ? (
              <Text style={{ fontSize: font.sm, color: c.muted }}>
                {t('wrapup.defaultApplies', { name: choiceName(shown.name, i18n.language) })}
              </Text>
            ) : null}
          </View>
        ) : (
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t('wrapup.outcome')}
            style={{ gap: 8 }}
          >
            {DISPOSITIONS.map((item) => {
              const selected = item === disposition;
              return (
                <Pressable
                  key={item}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: props.pending }}
                  disabled={props.pending}
                  onPress={() => setDisposition(item)}
                  style={{
                    minHeight: TOUCH,
                    justifyContent: 'center',
                    paddingHorizontal: 16,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: selected ? c.primaryBg : c.line,
                    backgroundColor: selected ? c.primaryBg : 'transparent',
                  }}
                >
                  <Text style={{ fontSize: font.md, color: selected ? c.primaryFg : c.text }}>
                    {t(`wrapup.${item}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </Card>

      {withNote ? (
        <Card>
          <Text
            nativeID="wrapup-note"
            style={{ fontSize: font.md, fontWeight: '600', color: c.text }}
          >
            {t('wrapup.note')}
          </Text>
          <TextInput
            accessibilityLabelledBy="wrapup-note"
            accessibilityLabel={t('wrapup.note')}
            accessibilityHint={t('wrapup.noteRule')}
            multiline
            editable={!props.pending}
            maxLength={NOTE_MAX + 50}
            value={note}
            onChangeText={setNote}
            placeholder={t('wrapup.notePlaceholder')}
            placeholderTextColor={c.muted}
            style={{
              minHeight: 120,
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
          <Text style={{ fontSize: font.sm, color: count > NOTE_MAX ? c.danger : c.muted }}>
            {t('wrapup.noteCount', { count: count.toLocaleString() })} · {t('wrapup.noteRule')}
            {left === undefined ? '' : ` · ${clock(left)}`}
          </Text>
        </Card>
      ) : null}

      {props.callback}

      {notOffered ? (
        <Text accessibilityLiveRegion="assertive" style={{ fontSize: font.md, color: c.danger }}>
          {t('wrapup.notOffered')}
        </Text>
      ) : failed ? (
        <Text accessibilityLiveRegion="assertive" style={{ fontSize: font.md, color: c.danger }}>
          {props.error ? `${t('wrapup.failed')} ${t(errorKey(props.error))}` : t('wrapup.failed')}
        </Text>
      ) : null}
      <Button
        variant="primary"
        block
        disabled={!valid || props.pending}
        label={props.pending ? t('wrapup.saving') : t('wrapup.save')}
        onPress={() => void save()}
      />
      {!valid && !props.pending ? (
        <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
          {outcome === null
            ? t('wrapup.pickOutcome')
            : unfilled
              ? t('wrapup.templateUnfilled')
              : t('wrapup.noteRule')}
        </Text>
      ) : null}
      <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
        {t(closesAt === undefined ? 'wrapup.notice' : 'wrapup.noticeLimit')}
      </Text>
    </ScrollView>
  );
}
