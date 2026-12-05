/**
 * #1095: the widget's own icon (set by the tenant's Admin in the Console). The version is the time the icon
 * last changed: it goes into the URL, so a new icon is a new URL and a cached old one is never shown.
 */
export function widgetIconUrl(
  base: string | URL,
  tenantId: string,
  widgetId: string,
  version: unknown,
): string | null {
  if (typeof version !== 'string' || !version) return null;
  const url = new URL(
    `public/${encodeURIComponent(tenantId)}/${encodeURIComponent(widgetId)}/icon`,
    base,
  );
  url.searchParams.set('v', version);
  return url.href;
}
