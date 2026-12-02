/** The Agent's choices on this phone (#1113): theme, language and vibration on incoming calls. */
import { isThemeName, type ThemeName } from './palette';

export interface Preferences {
  theme: ThemeName;
  locale: 'th' | 'en';
  vibrate: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = { theme: 'dark', locale: 'th', vibrate: true };

/** a missing or damaged value falls back field by field */
export function parsePreferences(raw: string | null | undefined): Preferences {
  let value: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      value = parsed as Record<string, unknown>;
  } catch {
    // keep the defaults
  }
  return {
    theme: isThemeName(value.theme) ? value.theme : DEFAULT_PREFERENCES.theme,
    locale:
      value.locale === 'en' || value.locale === 'th' ? value.locale : DEFAULT_PREFERENCES.locale,
    vibrate: typeof value.vibrate === 'boolean' ? value.vibrate : DEFAULT_PREFERENCES.vibrate,
  };
}
