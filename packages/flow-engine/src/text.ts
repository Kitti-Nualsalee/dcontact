import type { FlowLanguage, FlowScalar, LocalizedAudio, LocalizedText } from './document.js';

/** Picks the text for the run language, falling back to the other supported language. */
export function localize(text: LocalizedText | undefined, language: FlowLanguage): string {
  if (!text) return '';
  return text[language] ?? text.th ?? text.en ?? '';
}

/** Picks the prompt files for the run language, falling back to the other supported language. */
export function localizeAudio(
  audio: LocalizedAudio | undefined,
  language: FlowLanguage,
): readonly string[] {
  return [audio?.[language], audio?.th, audio?.en].find((clips) => clips && clips.length > 0) ?? [];
}

const PLACEHOLDER = /\{\{\s*(vars|system)\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Replaces `{{vars.key}}` and `{{system.key}}` with the current value. Unknown keys become an
 * empty string, so a message never shows template syntax to the customer.
 */
export function interpolate(
  template: string,
  scopes: {
    vars: Readonly<Record<string, FlowScalar>>;
    system: Readonly<Record<string, FlowScalar>>;
  },
): string {
  return template.replace(PLACEHOLDER, (_match, scope: 'vars' | 'system', key: string) => {
    const value = scopes[scope][key];
    return value === null || value === undefined ? '' : String(value);
  });
}

/** Placeholders a template reads, for compile-time checks. */
export function placeholders(template: string): { scope: 'vars' | 'system'; key: string }[] {
  return [...template.matchAll(PLACEHOLDER)].map((match) => ({
    scope: match[1] as 'vars' | 'system',
    key: match[2]!,
  }));
}

/** Normalizes a customer answer for option matching. */
export function normalizeAnswer(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

const encoder = new TextEncoder();

/** bytes of a string in UTF-8; works in the browser too (the Designer compiles flows locally) */
export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** Like `interpolate`, for a URL path: each value is URL-encoded, so it cannot add a segment or a query. */
export function interpolatePath(
  template: string,
  scopes: {
    vars: Readonly<Record<string, FlowScalar>>;
    system: Readonly<Record<string, FlowScalar>>;
  },
): string {
  return template.replace(PLACEHOLDER, (_match, scope: 'vars' | 'system', key: string) => {
    const value = scopes[scope][key];
    return value === null || value === undefined ? '' : encodeURIComponent(String(value));
  });
}
