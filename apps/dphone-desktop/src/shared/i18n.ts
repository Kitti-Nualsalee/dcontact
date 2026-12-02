/**
 * Message catalogs of D-Phone desktop, shared by the main process (tray, notifications, sign-in page) and the
 * renderer. Both languages load up front; `pnpm i18n:check` fails when a key is missing in either one.
 */
import desktopEn from '../locales/en/desktop.json';
import desktopTh from '../locales/th/desktop.json';

export const LOCALES = ['th', 'en'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'th';
export const NAMESPACE = 'desktop';

export const resources = {
  th: { desktop: desktopTh },
  en: { desktop: desktopEn },
} as const;

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}
