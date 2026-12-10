import {
  IssuerRoutedC360TokenIntrospector,
  KeycloakC360TokenIntrospector,
  type C360TokenIntrospector,
} from './customer-360-work-auth.js';
import { keycloakIssuers } from './keycloak-issuers.js';

/**
 * #1115: the Cus360 work introspector for every issuer the API accepts. The primary issuer is introspected at its
 * public URL as before. An additional issuer (the D-Phone phone host) is introspected only when
 * `C360_WORK_KEYCLOAK_BACKCHANNEL_URL` names Keycloak inside the stack; unset = tokens of that issuer get no Cus360
 */
export function c360WorkIntrospector(
  env: NodeJS.ProcessEnv,
  clientId: string,
  clientSecret: string,
  request?: typeof fetch,
  warn: (line: string) => void = console.warn,
): C360TokenIntrospector {
  const [primary, ...aliases] = keycloakIssuers(env);
  const byIssuer = new Map<string, C360TokenIntrospector>([
    [
      primary!,
      new KeycloakC360TokenIntrospector({
        issuer: primary!,
        clientId,
        clientSecret,
        fetch: request,
      }),
    ],
  ]);
  const backchannelUrl = env.C360_WORK_KEYCLOAK_BACKCHANNEL_URL?.trim();
  if (backchannelUrl)
    for (const issuer of aliases) {
      // an alias of another realm path than the backchannel stays without Cus360 (as unset) instead of failing start
      try {
        byIssuer.set(
          issuer,
          new KeycloakC360TokenIntrospector({
            issuer,
            clientId,
            clientSecret,
            backchannelUrl,
            fetch: request,
          }),
        );
      } catch {
        warn(
          JSON.stringify({
            event: 'c360.work.introspection.alias_skipped',
            issuer,
            reason: 'BACKCHANNEL_REALM_MISMATCH',
          }),
        );
      }
    }
  return new IssuerRoutedC360TokenIntrospector(primary!, byIssuer);
}
