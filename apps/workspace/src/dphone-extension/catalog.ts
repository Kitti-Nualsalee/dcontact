import type { PhoneStatus } from './runtime.js';
import english from './locales/en.json' with { type: 'json' };
import thai from './locales/th.json' with { type: 'json' };

export type Language = 'th' | 'en';

type Text = typeof thai & {
  status: Record<PhoneStatus, { label: string; detail: string }>;
};

// The D-Phone extension page loads before Workspace, so it keeps its own small catalog
export const catalog: Record<Language, Text> = { th: thai, en: english satisfies typeof thai };

const LANGUAGE = 'dphone.language';

/** remembered on this computer; Thai until the user chooses */
export function readLanguage(): Language {
  return localStorage.getItem(LANGUAGE) === 'en' ? 'en' : 'th';
}

export function rememberLanguage(language: Language): void {
  localStorage.setItem(LANGUAGE, language);
}
