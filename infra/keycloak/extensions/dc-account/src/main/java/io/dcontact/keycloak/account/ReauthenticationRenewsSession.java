package io.dcontact.keycloak.account;

import java.util.List;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.models.AuthenticatedClientSessionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.UserSessionModel;

/**
 * #1187 U7.3 (ADR-041): the last step of the browser forms — signing in again with every credential
 * starts the maximum lifespan of the SSO session over.
 *
 * <p>Keycloak keeps the start time of an existing session even for {@code prompt=login}, so a user
 * who renews before the maximum lifespan ends would still be cut off at the same minute. This step
 * must stay behind the password (and OTP) forms of the same flow, so a cookie alone never renews.
 *
 * <p>Keycloak refuses refresh tokens issued before the session started, so the other apps on this
 * SSO session (Console, D-Phone on this computer) must sign in again — silently, from the cookie. They
 * would have lost the session at the maximum lifespan anyway, and then would have needed the password.
 */
public class ReauthenticationRenewsSession implements Authenticator {

  static final ReauthenticationRenewsSession SINGLETON = new ReauthenticationRenewsSession();

  @Override
  public void authenticate(AuthenticationFlowContext context) {
    renew(context);
    context.success();
  }

  private static void renew(AuthenticationFlowContext context) {
    KeycloakSession session = context.getSession();
    RealmModel realm = context.getRealm();
    UserModel user = context.getUser();
    UserSessionModel current =
        session
            .sessions()
            .getUserSession(realm, context.getAuthenticationSession().getParentSession().getId());
    // a first sign-in has no session yet; switching to another user stays with Keycloak
    if (current == null || current.getUser() == null || !current.getUser().equals(user)) return;
    if (current.getState() != UserSessionModel.State.LOGGED_IN) return;

    List<AuthenticatedClientSessionModel> clients =
        List.copyOf(current.getAuthenticatedClientSessions().values());
    current.restartSession(
        realm,
        user,
        current.getLoginUsername(),
        context.getConnection().getRemoteHost(),
        current.getAuthMethod(),
        current.isRememberMe(),
        current.getBrokerSessionId(),
        current.getBrokerUserId());
    // a client session keeps its own start time, which also caps the refresh token
    clients.forEach(AuthenticatedClientSessionModel::restartClientSession);
  }

  @Override
  public void action(AuthenticationFlowContext context) {}

  @Override
  public boolean requiresUser() {
    return true;
  }

  @Override
  public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
    return true;
  }

  @Override
  public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {}

  @Override
  public void close() {}
}
