import type { DispositionChoice, DispositionChoices } from './agent-api.js';

export type DispositionLocale = 'th' | 'en';

export function dispositionName(name: { th: string; en: string }, locale: string): string {
  return locale === 'th' ? name.th : name.en;
}

/** At most this many choices without categories stay as toggle buttons */
export const BUTTON_LIMIT = 6;

export function usesButtons(choices: DispositionChoices): boolean {
  return (
    choices.dispositions.length <= BUTTON_LIMIT && choices.dispositions.every((d) => !d.category)
  );
}

export interface DispositionGroup {
  category: string | null;
  items: DispositionChoice[];
}

/** Groups keep the order the set lists them in: a category appears where its first item is */
export function groupChoices(choices: DispositionChoices): DispositionGroup[] {
  const groups: DispositionGroup[] = [];
  for (const item of choices.dispositions) {
    let group = groups.find((entry) => entry.category === item.category);
    if (!group) {
      group = { category: item.category, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

/** The choice shown as selected: the Agent's pick, else the queue default */
export function effectiveChoice(
  choices: DispositionChoices,
  selectedId: string | undefined,
): DispositionChoice | undefined {
  const id = selectedId ?? choices.defaultDispositionId ?? undefined;
  return choices.dispositions.find((item) => item.id === id);
}

/**
 * What the wrap-up body carries for the outcome: the picked id; nothing when the queue lets the server
 * apply its default; null when the Agent still has to choose.
 */
export function choiceForSubmit(
  choices: DispositionChoices,
  selectedId: string | undefined,
): { dispositionId?: string } | null {
  if (selectedId) return { dispositionId: selectedId };
  if (!choices.defaultDispositionId) return null;
  return choices.required ? { dispositionId: choices.defaultDispositionId } : {};
}

/** Whether a saved result is the one the intent asked for (a body without an outcome accepts the default) */
export function resultMatchesIntent(
  result: { disposition: string; dispositionId?: string | null },
  intent: { disposition?: string; dispositionId?: string },
): boolean {
  if (intent.dispositionId) return result.dispositionId === intent.dispositionId;
  if (intent.disposition) return result.disposition === intent.disposition;
  return true;
}

/** The saved result's label: the tenant name in the UI language, else null (caller falls back to the kind) */
export function savedDispositionName(
  result: { dispositionName?: { th: string; en: string } | null },
  locale: string,
): string | null {
  return result.dispositionName ? dispositionName(result.dispositionName, locale) : null;
}

/**
 * `loading` keeps the list that was on screen (a reload) so the form does not jump; `legacy` = the
 * deployment has no dispositions (404); `error` = the list could not be read, Save stays off until it can.
 */
export type ChoicesState =
  | { status: 'loading'; previous?: DispositionChoices }
  | { status: 'legacy' }
  | { status: 'error' }
  | { status: 'ready'; choices: DispositionChoices };
