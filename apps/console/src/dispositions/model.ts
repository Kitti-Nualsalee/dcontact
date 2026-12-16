/** AM3: pure helpers behind the Dispositions page — drafts, checks, ordering and error mapping */
import {
  DispositionsApiError,
  type DispositionSetView,
  type DispositionView,
  type OutcomeKind,
  type QueueBindingView,
  type QueueRef,
} from './api.js';

export const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const NAME_MAX = 80;
export const CATEGORY_MAX = 80;
export const OUTCOME_KINDS: readonly OutcomeKind[] = ['CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED'];

/** the name an Agent sees in the given language, falling back to the other one when it is empty */
export function dispositionName(item: DispositionView, language: 'th' | 'en'): string {
  const [first, second] =
    language === 'en' ? [item.nameEn, item.nameTh] : [item.nameTh, item.nameEn];
  return first.trim() || second.trim() || item.code;
}

/** `Category › Name`, or only the name when there is no category */
export function dispositionPath(item: DispositionView, language: 'th' | 'en'): string {
  const name = dispositionName(item, language);
  return item.category ? `${item.category} › ${name}` : name;
}

export interface DispositionGroup {
  /** `null` = no category */
  category: string | null;
  items: DispositionView[];
}

/** groups by category (no category first, then A–Z), each group sorted by the name in the given language */
export function groupByCategory(
  items: readonly DispositionView[],
  language: 'th' | 'en',
): DispositionGroup[] {
  const groups = new Map<string, DispositionGroup>();
  for (const item of items) {
    const key = item.category ?? '';
    const group = groups.get(key) ?? { category: item.category, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  const compare = (a: string, b: string) => a.localeCompare(b, language === 'en' ? 'en' : 'th');
  return [...groups.values()]
    .sort((a, b) => {
      if (a.category === null) return b.category === null ? 0 : -1;
      if (b.category === null) return 1;
      return compare(a.category, b.category);
    })
    .map((group) => ({
      ...group,
      items: [...group.items].sort((a, b) =>
        compare(dispositionName(a, language), dispositionName(b, language)),
      ),
    }));
}

/** ───────────── a disposition ───────────── */

export interface DispositionDraft {
  code: string;
  nameTh: string;
  nameEn: string;
  category: string;
  outcomeKind: OutcomeKind;
  enabled: boolean;
}

export function newDispositionDraft(): DispositionDraft {
  return {
    code: '',
    nameTh: '',
    nameEn: '',
    category: '',
    outcomeKind: 'CUSTOMER_ASSISTED',
    enabled: true,
  };
}

export function dispositionDraft(item: DispositionView): DispositionDraft {
  return {
    code: item.code,
    nameTh: item.nameTh,
    nameEn: item.nameEn,
    category: item.category ?? '',
    outcomeKind: item.outcomeKind,
    enabled: item.enabled,
  };
}

export type DispositionProblem =
  'codeRequired' | 'codeFormat' | 'nameThRequired' | 'nameEnRequired' | 'tooLong';

export interface DispositionProblems {
  code?: DispositionProblem;
  nameTh?: DispositionProblem;
  nameEn?: DispositionProblem;
  category?: DispositionProblem;
}

/** `code` is checked only for a new disposition: it cannot change afterwards */
export function dispositionProblems(draft: DispositionDraft, isNew: boolean): DispositionProblems {
  const problems: DispositionProblems = {};
  if (isNew) {
    if (!draft.code.trim()) problems.code = 'codeRequired';
    else if (!CODE_PATTERN.test(draft.code.trim())) problems.code = 'codeFormat';
  }
  if (!draft.nameTh.trim()) problems.nameTh = 'nameThRequired';
  else if (draft.nameTh.trim().length > NAME_MAX) problems.nameTh = 'tooLong';
  if (!draft.nameEn.trim()) problems.nameEn = 'nameEnRequired';
  else if (draft.nameEn.trim().length > NAME_MAX) problems.nameEn = 'tooLong';
  if (draft.category.trim().length > CATEGORY_MAX) problems.category = 'tooLong';
  return problems;
}

export function hasDispositionProblems(problems: DispositionProblems): boolean {
  return Object.keys(problems).length > 0;
}

export function dispositionInput(draft: DispositionDraft) {
  return {
    nameTh: draft.nameTh.trim(),
    nameEn: draft.nameEn.trim(),
    category: draft.category.trim() || null,
    outcomeKind: draft.outcomeKind,
  };
}

export function sameDisposition(a: DispositionDraft, b: DispositionDraft): boolean {
  return (
    a.code === b.code &&
    a.nameTh === b.nameTh &&
    a.nameEn === b.nameEn &&
    a.category === b.category &&
    a.outcomeKind === b.outcomeKind &&
    a.enabled === b.enabled
  );
}

/** ───────────── a set ───────────── */

export function moveItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return [...items];
  const next = [...items];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function removeItem<T>(items: readonly T[], index: number): T[] {
  return items.filter((_, at) => at !== index);
}

/** dispositions that can still be added to a set: not in it yet, enabled ones first */
export function availableToAdd(
  dispositions: readonly DispositionView[],
  items: readonly string[],
): DispositionView[] {
  const used = new Set(items);
  return dispositions.filter((item) => !used.has(item.id) && item.enabled);
}

export type SetProblem = 'nameRequired' | 'nameTooLong' | 'itemsRequired' | 'itemsTooMany';

export interface SetProblems {
  name?: SetProblem;
  items?: SetProblem;
}

export function setProblems(
  name: string,
  items: readonly string[],
  itemLimit: number,
): SetProblems {
  const problems: SetProblems = {};
  if (!name.trim()) problems.name = 'nameRequired';
  else if (name.trim().length > NAME_MAX) problems.name = 'nameTooLong';
  if (items.length === 0) problems.items = 'itemsRequired';
  else if (items.length > itemLimit) problems.items = 'itemsTooMany';
  return problems;
}

export function sameItems(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** ───────────── a queue binding ───────────── */

export interface QueueDraft {
  /** `null` = the tenant default set */
  setId: string | null;
  required: boolean;
  defaultDispositionId: string | null;
  /** AM2.2: the queue closes work after a time limit (set on the queue's own page), and that needs a default */
  limited: boolean;
}

export function queueDraft(binding: QueueBindingView): QueueDraft {
  return {
    setId: binding.setId,
    required: binding.required,
    defaultDispositionId: binding.defaultDispositionId,
    limited: typeof binding.wrapupLimitSec === 'number',
  };
}

export function sameQueueDraft(a: QueueDraft, b: QueueDraft): boolean {
  return (
    a.setId === b.setId &&
    a.required === b.required &&
    a.defaultDispositionId === b.defaultDispositionId
  );
}

/** the set a queue really uses: the one it is bound to, or the tenant default */
export function effectiveSet(
  setId: string | null,
  sets: readonly DispositionSetView[],
): DispositionSetView | undefined {
  return setId ? sets.find((set) => set.id === setId) : sets.find((set) => set.isDefault);
}

/** the enabled dispositions of a set, in the order an Agent sees them */
export function setChoices(
  set: DispositionSetView | undefined,
  dispositions: readonly DispositionView[],
): DispositionView[] {
  if (!set) return [];
  const byId = new Map(dispositions.map((item) => [item.id, item]));
  return set.items.flatMap((id) => {
    const item = byId.get(id);
    return item?.enabled ? [item] : [];
  });
}

/** changing the set drops a default that the new set does not offer */
export function withSet(
  draft: QueueDraft,
  setId: string | null,
  sets: readonly DispositionSetView[],
  dispositions: readonly DispositionView[],
): QueueDraft {
  const choices = setChoices(effectiveSet(setId, sets), dispositions);
  const keep = choices.some((item) => item.id === draft.defaultDispositionId);
  return { ...draft, setId, defaultDispositionId: keep ? draft.defaultDispositionId : null };
}

export type QueueProblem = 'defaultRequired' | 'defaultNotInSet';

/** an optional queue, or one with a time limit, needs a default that is enabled and offered by the queue's set */
export function queueProblem(
  draft: QueueDraft,
  sets: readonly DispositionSetView[],
  dispositions: readonly DispositionView[],
): QueueProblem | undefined {
  if (draft.required && !draft.limited) return undefined;
  if (!draft.defaultDispositionId) return 'defaultRequired';
  const choices = setChoices(effectiveSet(draft.setId, sets), dispositions);
  return choices.some((item) => item.id === draft.defaultDispositionId)
    ? undefined
    : 'defaultNotInSet';
}

export function queueInput(draft: QueueDraft) {
  return {
    setId: draft.setId,
    required: draft.required,
    // a required queue has no use for a default: sending one would only make the API check it
    defaultDispositionId: draft.required && !draft.limited ? null : draft.defaultDispositionId,
  };
}

/** ───────────── errors ───────────── */

const API_ERRORS: ReadonlySet<string> = new Set([
  'VALIDATION_FAILED',
  'CODE_TAKEN',
  'NAME_TAKEN',
  'LIMIT_REACHED',
  'STALE',
  'NOT_FOUND',
  'FORBIDDEN',
  'DISPOSITION_IS_DEFAULT',
  'DEFAULT_SET',
  'SET_IN_USE',
  'SET_WOULD_BE_EMPTY',
  'NETWORK',
]);

export type DispositionsErrorKey =
  | 'VALIDATION_FAILED'
  | 'CODE_TAKEN'
  | 'NAME_TAKEN'
  | 'LIMIT_REACHED'
  | 'STALE'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'DISPOSITION_IS_DEFAULT'
  | 'DEFAULT_SET'
  | 'SET_IN_USE'
  | 'SET_WOULD_BE_EMPTY'
  | 'NETWORK'
  | 'SIGNED_OUT'
  | 'UNAVAILABLE'
  | 'UNKNOWN';

export interface DispositionsError {
  key: DispositionsErrorKey;
  field?: string;
  queues?: QueueRef[];
  /** sets that would be left with no enabled disposition */
  sets?: QueueRef[];
}

/** which message explains a failed call, the field it is about and the queues that block it */
export function dispositionsError(error: unknown): DispositionsError {
  if (!(error instanceof DispositionsApiError)) return { key: 'UNKNOWN' };
  const extra = {
    ...(error.field ? { field: error.field } : {}),
    ...(error.queues ? { queues: error.queues } : {}),
    ...(error.sets ? { sets: error.sets } : {}),
  };
  if (error.status === 401) return { key: 'SIGNED_OUT' };
  if (error.code && API_ERRORS.has(error.code))
    return { key: error.code as DispositionsErrorKey, ...extra };
  if (error.status === 403) return { key: 'FORBIDDEN' };
  // the routes exist only where the deployment turned the feature on
  if (error.status === 404) return { key: 'UNAVAILABLE' };
  return { key: 'UNKNOWN' };
}

/** the message for an error that comes from the sets tab, where a default is about a set and not one disposition */
export function setErrorKey(key: DispositionsErrorKey): string {
  return key === 'DISPOSITION_IS_DEFAULT' ? 'SET_ITEM_IS_DEFAULT' : key;
}

/** a copy that is out of date, or an item someone else removed: the list has to be read again */
export function needsReload(key: DispositionsErrorKey): boolean {
  return key === 'STALE' || key === 'NOT_FOUND';
}
