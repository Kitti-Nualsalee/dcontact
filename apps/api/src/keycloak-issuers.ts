/**
 * #1121: the issuers whose access tokens the API accepts. `KEYCLOAK_ISSUER` is the one every service signs in with;
 * `KEYCLOAK_ADDITIONAL_ISSUERS` (comma separated) adds the same realm reached under another public host, such as
 * the host the D-Phone mobile app uses over the internet when Keycloak takes its hostname from the request.
 * Every entry must be an https URL of a realm (`.../realms/<name>`), so a typo cannot widen what is trusted.
 */
export function keycloakIssuers(environment: NodeJS.ProcessEnv): string[] {
  const primary = environment.KEYCLOAK_ISSUER;
  if (!primary) throw new Error('KEYCLOAK_ISSUER is required');
  const extra = (environment.KEYCLOAK_ADDITIONAL_ISSUERS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  for (const issuer of extra) {
    let url: URL;
    try {
      url = new URL(issuer);
    } catch {
      throw new Error(`KEYCLOAK_ADDITIONAL_ISSUERS entry is not a URL: ${issuer}`);
    }
    if (
      url.protocol !== 'https:' ||
      url.search ||
      url.hash ||
      url.username ||
      !/\/realms\/[^/]+$/.test(url.pathname)
    )
      throw new Error(`KEYCLOAK_ADDITIONAL_ISSUERS entry must be an https realm URL: ${issuer}`);
  }
  return [...new Set([primary, ...extra])];
}
