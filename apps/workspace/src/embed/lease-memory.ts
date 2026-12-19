/**
 * #1340 C1: the lease this iframe held before a reload, kept for the life of the tab (sessionStorage is per tab and
 * per origin, and survives a reload). The server hands the same lease back only to the same user, surface and host origin.
 */
export function createLeaseMemory(storage: () => Storage, hostOrigin: string) {
  const key = `dphone-embed:lease:${hostOrigin}`;
  const read = () => {
    try {
      return storage().getItem(key) ?? undefined;
    } catch {
      return undefined;
    }
  };
  // read at load: the lease change callback reports "none" first, which must not erase it before the acquire
  let remembered = read();
  let held = false;
  return {
    resume: () => remembered,
    changed: (leaseId: string | undefined) => {
      try {
        if (leaseId) {
          held = true;
          remembered = leaseId;
          storage().setItem(key, leaseId);
        } else if (held) {
          held = false;
          remembered = undefined;
          storage().removeItem(key);
        }
      } catch {
        // a page without storage simply cannot resume
      }
    },
  };
}
