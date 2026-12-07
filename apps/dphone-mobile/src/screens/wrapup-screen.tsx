/**
 * Wrap-up after a call taken on the phone (#1115), as the call's queue asks: outcome and note (`VOICE_NOTE_V1`) or
 * outcome only (`LEGACY`), like Workspace. Until it is saved the server routes no new call to this Agent, so it
 * takes the whole screen.
 */
import { useState, type ReactNode } from 'react';
import { AccessibilityInfo, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  DISPOSITIONS,
  NOTE_MAX,
  wrapupNote,
  type Disposition,
  type WrapupPolicy,
} from '../agent-api';
import type { CallContext } from '../call-context';
import { CallDetails } from './call-details';
import { Button, Card, font, TOUCH, usePalette } from '../ui/kit';
import { errorKey } from './work-card';

export function WrapupScreen(props: {
  caller: string | null;
  context?: CallContext;
  policy: WrapupPolicy;
  pending: boolean;
  onSave(disposition: Disposition, note: string): Promise<boolean>;
  /** shown above save: a callback for this customer */
  callback?: ReactNode;
  /** the server code of the last failure */
  error?: string;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const [disposition, setDisposition] = useState<Disposition>();
  const [note, setNote] = useState('');
  const [failed, setFailed] = useState(false);
  const peer = props.context?.peer;
  const who = peer ? [peer.name, peer.number].filter(Boolean).join(' · ') : props.caller;
  const withNote = props.policy === 'VOICE_NOTE_V1';
  const valid = disposition !== undefined && (!withNote || wrapupNote(note) !== undefined);
  const count = Array.from(note.trim()).length;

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
      </View>

      <Card>
        <Text style={{ fontSize: font.md, fontWeight: '600', color: c.text }}>
          {t('wrapup.outcome')}
        </Text>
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
          </Text>
        </Card>
      ) : null}

      {props.callback}

      {failed ? (
        <Text accessibilityLiveRegion="assertive" style={{ fontSize: font.md, color: c.danger }}>
          {props.error ? `${t('wrapup.failed')} ${t(errorKey(props.error))}` : t('wrapup.failed')}
        </Text>
      ) : null}
      <Button
        variant="primary"
        block
        disabled={!valid || props.pending}
        label={props.pending ? t('wrapup.saving') : t('wrapup.save')}
        onPress={async () => {
          if (!disposition) return;
          const saved = await props.onSave(disposition, note);
          setFailed(!saved);
          // the screen goes away on success: say so for TalkBack
          if (saved) AccessibilityInfo.announceForAccessibility(t('wrapup.saved'));
        }}
      />
      {!valid && !props.pending ? (
        <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
          {disposition === undefined ? t('wrapup.pickOutcome') : t('wrapup.noteRule')}
        </Text>
      ) : null}
      <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
        {t('wrapup.notice')}
      </Text>
    </ScrollView>
  );
}
