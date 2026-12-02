/**
 * #1095: rules of the Customer channels pages that do not depend on React or on one channel type
 *
 * the server still makes the final decision; these checks only save a round trip and place the message under the field
 */
export const NAME_MAX = 60;
export const ICON_MAX_BYTES = 64 * 1024;
export const ICON_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const CAPACITY_RANGE = { min: 1, max: 10 } as const;

/** what the Admin chose for the icon; nothing is sent until the form is saved */
export type IconDraft = { kind: 'keep' } | { kind: 'staged'; file: File } | { kind: 'remove' };
export const KEEP_ICON: IconDraft = { kind: 'keep' };

/** keys are relative to the `customerChannels` namespace */
export type IconCheck = { ok: true } | { ok: false; messageKey: string; size?: number };

export function checkIconFile(file: Pick<File, 'type' | 'size'>): IconCheck {
  if (!(ICON_TYPES as readonly string[]).includes(file.type))
    return { ok: false, messageKey: 'identity.iconType' };
  if (file.size > ICON_MAX_BYTES)
    return { ok: false, messageKey: 'identity.iconSize', size: Math.ceil(file.size / 1024) };
  if (file.size === 0) return { ok: false, messageKey: 'identity.iconType' };
  return { ok: true };
}

/** the characters the server refuses in a name: control characters, line separators and lone surrogates */
/* eslint-disable no-control-regex */
const NAME_FORBIDDEN =
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
/* eslint-enable no-control-regex */

export function nameError(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return 'identity.nameRequired';
  if (NAME_FORBIDDEN.test(trimmed)) return 'identity.nameInvalid';
  if ([...trimmed].length > NAME_MAX) return 'identity.nameTooLong';
  return undefined;
}

/** a server rejection of the icon, as the message shown under the icon field; undefined for anything else */
export function iconServerError(status: number, code: string | undefined): string | undefined {
  if (status === 413 || code === 'ICON_TOO_LARGE') return 'identity.iconSize';
  if (code === 'ICON_DIMENSIONS_REJECTED') return 'identity.iconDimensions';
  if (status === 415 || code === 'ICON_TYPE_REJECTED') return 'identity.iconRejected';
  return undefined;
}

export const capacityValue = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= CAPACITY_RANGE.min && value <= CAPACITY_RANGE.max ? value : undefined;
};

export interface SortableChannel {
  displayName: string;
}

/** registry order first, then the name in the current language */
export function sortChannels<T extends SortableChannel & { type: string }>(
  rows: readonly T[],
  typeOrder: readonly string[],
  locale: string,
): T[] {
  return [...rows].sort(
    (a, b) =>
      typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type) ||
      a.displayName.localeCompare(b.displayName, locale),
  );
}

/** the size shown in the "too large" message: the staged file, whatever the server measured */
export const iconSizeKb = (icon: IconDraft): number | undefined =>
  icon.kind === 'staged' ? Math.ceil(icon.file.size / 1024) : undefined;

/** "Remove icon" ends with no icon: a saved image is deleted on save, a staged one is simply dropped */
export function afterRemove(icon: IconDraft, hasSaved: boolean): IconDraft {
  return hasSaved && icon.kind !== 'remove' ? { kind: 'remove' } : KEEP_ICON;
}
