import type { DispositionChoice, DispositionChoices } from './agent-api';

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
 * What the body carries for the outcome: the picked id; nothing when the queue lets the server apply its
 * default (optional); null while the Agent still has to choose.
 */
export function choiceForSubmit(
  choices: DispositionChoices,
  selectedId: string | undefined,
): { dispositionId?: string } | null {
  if (selectedId) return { dispositionId: selectedId };
  if (!choices.defaultDispositionId) return null;
  return choices.required ? { dispositionId: choices.defaultDispositionId } : {};
}

export function choiceName(name: { th: string; en: string }, language: string): string {
  return language.startsWith('th') ? name.th : name.en;
}
