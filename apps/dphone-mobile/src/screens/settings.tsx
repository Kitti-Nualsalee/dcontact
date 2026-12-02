/**
 * Settings tab (#1113): incoming-call vibration, theme, language, this device and server, clearing the call history
 * kept on the phone, changing the setup and signing out. The call screen covers this tab during a call.
 */
import { useState } from 'react';
import { AccessibilityInfo, Pressable, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { ThemeName } from '../palette';
import type { Preferences } from '../preferences';
import {
  Avatar,
  Card,
  font,
  initials,
  Row,
  SectionTitle,
  Segmented,
  Toggle,
  usePalette,
} from '../ui/kit';

export function SettingsTab(props: {
  user: { name: string; username: string };
  preferences: Preferences;
  onPreferences(next: Preferences): void;
  deviceLabel: string;
  server: string;
  signInHost: string;
  version: string;
  hasHistory: boolean;
  onClearHistory(): void;
  onChangeSetup(): void;
  onSignOut(): void;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const [cleared, setCleared] = useState(false);
  const prefs = props.preferences;
  const set = (patch: Partial<Preferences>) => props.onPreferences({ ...prefs, ...patch });

  return (
    <>
      <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
        <Avatar text={initials(props.user.name)} size={56} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: font.lg, fontWeight: '600', color: c.text }}>
            {props.user.name}
          </Text>
          <Text style={{ fontSize: font.base, color: c.muted }}>{props.user.username}</Text>
        </View>
      </Card>

      <SectionTitle>{t('settings.calls')}</SectionTitle>
      <Card padded={false}>
        <Row
          label={t('settings.vibrate')}
          hint={t('settings.vibrateHint')}
          right={
            <Toggle
              label={t('settings.vibrate')}
              value={prefs.vibrate}
              onChange={(vibrate) => set({ vibrate })}
            />
          }
        />
        <Row label={t('settings.audioRoute')} hint={t('settings.audioRouteHint')} last />
      </Card>

      <SectionTitle>{t('settings.display')}</SectionTitle>
      <Text style={{ marginHorizontal: 6, fontSize: font.base, color: c.text }}>
        {t('settings.theme')}
      </Text>
      <Segmented<ThemeName>
        label={t('settings.theme')}
        value={prefs.theme}
        onChange={(theme) => set({ theme })}
        options={[
          { value: 'dark', label: t('settings.themes.dark') },
          { value: 'light', label: t('settings.themes.light') },
        ]}
      />
      <Text style={{ marginHorizontal: 6, fontSize: font.base, color: c.text }}>
        {t('settings.language')}
      </Text>
      <Segmented<'th' | 'en'>
        label={t('settings.language')}
        value={prefs.locale}
        onChange={(locale) => set({ locale })}
        options={[
          { value: 'th', label: t('languages.th') },
          { value: 'en', label: t('languages.en') },
        ]}
      />

      <SectionTitle>{t('settings.device')}</SectionTitle>
      <Card padded={false}>
        <Row label={t('settings.deviceName')} value={props.deviceLabel} />
        <Row label={t('settings.server')} value={props.server} />
        <Row label={t('settings.signInHost')} value={props.signInHost} />
        <Row
          label={t('settings.clearHistory')}
          hint={cleared ? t('settings.cleared') : t('settings.clearHistoryHint')}
          onPress={
            props.hasHistory
              ? () => {
                  props.onClearHistory();
                  setCleared(true);
                  AccessibilityInfo.announceForAccessibility(t('settings.cleared'));
                }
              : undefined
          }
          accessibilityLabel={t('settings.clearHistory')}
        />
        <Row
          label={t('settings.changeSetup')}
          hint={t('settings.changeSetupHint')}
          onPress={props.onChangeSetup}
          last
        />
      </Card>

      <Card padded={false}>
        <Pressable
          accessibilityRole="button"
          onPress={props.onSignOut}
          style={({ pressed }) => ({
            minHeight: 56,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: pressed ? c.surface2 : 'transparent',
          })}
        >
          <Text style={{ fontSize: font.md, fontWeight: '600', color: c.danger }}>
            {t('account.signOut')}
          </Text>
        </Pressable>
      </Card>
      <Text style={{ fontSize: font.sm, color: c.muted, textAlign: 'center' }}>
        {t('settings.version', { version: props.version })}
      </Text>
    </>
  );
}
