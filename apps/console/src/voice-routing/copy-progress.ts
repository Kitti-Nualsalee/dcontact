/** The parts of a copy, in the order they are made. */
export const COPY_STEPS = ['create', 'settings', 'skills', 'afterWork'] as const;
export type CopyStep = (typeof COPY_STEPS)[number];

/** What a copy does not get although everything went well. */
export const NOT_COPIED = ['skills', 'transcription', 'afterWorkDefault'] as const;
export type NotCopied = (typeof NOT_COPIED)[number];

/** A copy that is only half made. Kept in the browser tab, so the Admin can leave the page and continue later. */
export interface CopyProgress {
  copyId: string;
  sourceId: string;
  sourceTeamId: string | null;
  done: CopyStep[];
  /** found while the finished parts were copied */
  missed: NotCopied[];
}

const UUID = /^[0-9a-f-]{36}$/i;
// also in memory, for a browser without storage
const memory = new Map<string, CopyProgress>();
const keyOf = (identityKey: string, copyId: string) => `dc:voice-copy:${identityKey}:${copyId}`;

export function readCopyProgress(identityKey: string, copyId: string): CopyProgress | undefined {
  const key = keyOf(identityKey, copyId);
  const kept = memory.get(key);
  if (kept) return kept;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Partial<CopyProgress> | null;
    if (!value || value.copyId !== copyId || !UUID.test(value.sourceId ?? '')) return undefined;
    return {
      copyId,
      sourceId: value.sourceId!,
      sourceTeamId: typeof value.sourceTeamId === 'string' ? value.sourceTeamId : null,
      done: COPY_STEPS.filter((step) => Array.isArray(value.done) && value.done.includes(step)),
      missed: NOT_COPIED.filter(
        (part) => Array.isArray(value.missed) && value.missed.includes(part),
      ),
    };
  } catch {
    return undefined;
  }
}

export function writeCopyProgress(identityKey: string, progress: CopyProgress): void {
  const key = keyOf(identityKey, progress.copyId);
  memory.set(key, progress);
  try {
    sessionStorage.setItem(key, JSON.stringify(progress));
  } catch {
    /* storage disabled */
  }
}

export function forgetCopyProgress(identityKey: string, copyId: string): void {
  const key = keyOf(identityKey, copyId);
  memory.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* storage disabled */
  }
}
