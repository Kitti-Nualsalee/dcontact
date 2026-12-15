/**
 * The page the system browser shows after the sign-in redirect reaches D-Phone. Plain HTML with inline styles
 * only (the loopback server sends `default-src 'none'`); the text comes from the catalogs.
 */
import type { TFunction } from 'i18next';
import type { Locale } from '../shared/i18n';

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** `silent`: the app asked by itself and the outcome shows in the app, so the page promises nothing */
export function callbackPage(
  t: TFunction,
  locale: Locale,
  result: 'success' | 'error' | 'silent',
): string {
  const title = escape(t('app.title'));
  const message = escape(t(`callback.${result}`));
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 90vh; margin: 0">
<main style="max-width: 28rem; text-align: center"><h1 style="font-size: 1.25rem">${title}</h1><p>${message}</p></main>
</body></html>`;
}
