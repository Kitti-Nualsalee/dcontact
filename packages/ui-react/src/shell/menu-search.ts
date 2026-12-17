import type { HostApp } from './navigation.js';
import type { ShellArea, ShellAreaItem } from './types.js';

/** #1187 U7.2: one menu entry the search can open */
export interface MenuSearchItem {
  /** unique in the list */
  id: string;
  label: string;
  /** where it sits in the menus, e.g. the area's name; searched too */
  context?: string;
  href: string;
  icon?: string;
  external?: boolean;
  hostApp?: HostApp;
  /** opens it in place; without it the link navigates */
  onSelect?: () => void;
}

/** every page of the given areas, with the area (after `prefix`) as its context */
export function menuSearchItems(
  areas: readonly ShellArea[],
  options: { prefix?: string; onSelect?: (item: ShellAreaItem) => (() => void) | undefined } = {},
): MenuSearchItem[] {
  return areas.flatMap((area) =>
    area.sections.flatMap((section) =>
      section.items.map((item) => {
        // an area named like the page or the prefix says nothing twice
        const place = [
          ...(options.prefix ? [options.prefix] : []),
          ...(area.label === item.label || area.label === options.prefix ? [] : [area.label]),
        ];
        const onSelect = item.external ? undefined : options.onSelect?.(item);
        return {
          id: [area.id, item.id, item.pageId].filter(Boolean).join(':'),
          label: item.label,
          ...(place.length > 0 ? { context: place.join(' / ') } : {}),
          href: item.href,
          icon: `area-${area.id}`,
          external: item.external,
          ...(item.hostApp ? { hostApp: item.hostApp } : {}),
          ...(onSelect ? { onSelect } : {}),
        };
      }),
    ),
  );
}

/** entries holding every word of the query in their name or place; names that start with the query come first */
export function filterMenu(items: readonly MenuSearchItem[], query: string): MenuSearchItem[] {
  const text = query.trim().toLocaleLowerCase();
  if (!text) return [...items];
  const words = text.split(/\s+/);
  const rank = (item: MenuSearchItem) => {
    const label = item.label.toLocaleLowerCase();
    if (label.startsWith(text)) return 0;
    return words.every((word) => label.includes(word)) ? 1 : 2;
  };
  return items
    .filter((item) => {
      const haystack = `${item.label} ${item.context ?? ''}`.toLocaleLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}
