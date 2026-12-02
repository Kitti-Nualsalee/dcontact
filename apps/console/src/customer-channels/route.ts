/**
 * #1095: where the Customer channels page is, kept in the query (no personal data; the id is an opaque uuid)
 *
 * `?view=customer-channels` is the list, `&type=webchat&id=<uuid>` a channel, `&type=line&new=1` the create form
 */
export type ChannelRoute =
  { kind: 'list' } | { kind: 'detail'; type: string; id: string } | { kind: 'new'; type: string };

export const CUSTOMER_CHANNELS_VIEW = 'customer-channels';
/** bookmarks from before the two pages were one */
export const LEGACY_CHANNEL_VIEWS: ReadonlySet<string> = new Set([
  'webchat-settings',
  'line-settings',
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** a type this build does not know, or an id that is not a uuid, falls back to the list */
export function readRoute(url: URL, knownTypes: readonly string[]): ChannelRoute {
  if (url.searchParams.get('view') !== CUSTOMER_CHANNELS_VIEW) return { kind: 'list' };
  const type = url.searchParams.get('type');
  if (!type || !knownTypes.includes(type)) return { kind: 'list' };
  const id = url.searchParams.get('id');
  if (id && UUID.test(id)) return { kind: 'detail', type, id };
  if (url.searchParams.get('new') === '1') return { kind: 'new', type };
  return { kind: 'list' };
}

/** the address of a route, keeping the tenant and any other parameter the shell uses */
export function routeUrl(current: URL, route: ChannelRoute): URL {
  const next = new URL(current.href);
  next.searchParams.set('view', CUSTOMER_CHANNELS_VIEW);
  for (const key of ['type', 'id', 'new']) next.searchParams.delete(key);
  if (route.kind !== 'list') next.searchParams.set('type', route.type);
  if (route.kind === 'detail') next.searchParams.set('id', route.id);
  if (route.kind === 'new') next.searchParams.set('new', '1');
  return next;
}

export const sameRoute = (a: ChannelRoute, b: ChannelRoute) =>
  a.kind === b.kind &&
  (a.kind === 'list' ||
    (b.kind !== 'list' &&
      a.type === b.type &&
      (a.kind === 'new' || (b.kind === 'detail' && a.id === b.id))));
