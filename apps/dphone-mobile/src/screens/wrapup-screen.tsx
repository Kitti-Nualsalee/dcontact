/**
 * Wrap-up after a call taken on the phone (#1115): the outcome and a note, as Workspace's voice wrap-up v1. Until it
 * is saved the server routes no new call to this Agent, so it takes the whole screen.
 */
import { useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { DISPOSITIONS, NOTE_MAX, wrapupNote, type Disposition } from '../agent-api';
import { Button, Card, font, TOUCH, usePalette } from '../ui/kit';

export function WrapupScreen(props: {
  caller: string | null;
  supported: boolean;
  pending: boolean;
  onSave(disposition: Disposition, note: string): Promise<boolean>;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const [disposition, setDisposition] = useState<Disposition>();
  const [note, setNote] = useState('');
  const [failed, setFailed] = useState(false);
  const valid = disposition !== undefined && wrapupNote(note) !== undefined;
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
        {props.caller ? (
          <Text style={{ fontSize: font.md, color: c.muted }}>{props.caller}</Text>
        ) : null}
      </View>

      {!props.supported ? (
        <Card>
          <Text style={{ fontSize: font.md, lineHeight: 24, color: c.text }}>
            {t('wrapup.inWorkspace')}
          </Text>
        </Card>
      ) : (
        <>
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
                    accessibilityState={{ checked: selected }}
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
          {failed ? (
            <Text
              accessibilityLiveRegion="assertive"
              style={{ fontSize: font.md, color: c.danger }}
            >
              {t('wrapup.failed')}
            </Text>
          ) : null}
          <Button
            variant="primary"
            block
            disabled={!valid || props.pending}
            label={props.pending ? t('wrapup.saving') : t('wrapup.save')}
            onPress={async () => {
              if (!disposition) return;
              setFailed(!(await props.onSave(disposition, note)));
            }}
          />
          <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
            {t('wrapup.notice')}
          </Text>
        </>
      )}
    </ScrollView>
  );
}
