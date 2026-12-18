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

/** a path segment that would move up or stay: `.`, `..`, or an empty one (`//`) */
const DOT_SEGMENT = /(^|\/)(\.|%2e){1,2}(\/|$)|\/\//i;

/**
 * Like `interpolate`, for a URL path: each value is URL-encoded, so it cannot add a segment or a query.
 * Returns null when the result would not stay under the endpoint's base path: a value that is empty, `.`
 * or `..`, or a path that ends with a dot segment or an empty one.
 */
export function interpolatePath(
  template: string,
  scopes: {
    vars: Readonly<Record<string, FlowScalar>>;
    system: Readonly<Record<string, FlowScalar>>;
  },
): string | null {
  let unsafe = false;
  const path = template.replace(PLACEHOLDER, (_match, scope: 'vars' | 'system', key: string) => {
    const value = scopes[scope][key];
    const text = value === null || value === undefined ? '' : String(value);
    if (text === '' || text === '.' || text === '..') unsafe = true;
    return encodeURIComponent(text);
  });
  return unsafe || DOT_SEGMENT.test(path.split('?')[0]!) ? null : path;
}
