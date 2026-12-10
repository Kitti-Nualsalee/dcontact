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
    for (const issuer of aliases)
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
  return new IssuerRoutedC360TokenIntrospector(primary!, byIssuer);
}
