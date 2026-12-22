/** #1331 values a BOT or API step sends out or takes back */

/**
 * A new variable never inherits the permission given to the one before it: a sensitive value leaves
 * only when ticked for itself (ADR-042 §9).
 */
export function withVariable<T extends { var: string }>(item: T, variable: string): T {
  if (item.var === variable) return item;
  const { allowSensitive: _old, ...rest } = item as T & { allowSensitive?: boolean };
  return { ...rest, var: variable } as T;
}
