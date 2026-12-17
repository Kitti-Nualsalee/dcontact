package io.dcontact.keycloak.account;

import java.util.List;
import java.util.Map;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.models.AuthenticatedClientSessionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.UserSessionModel;
import org.keycloak.services.managers.AuthenticationManager;
import org.keycloak.sessions.AuthenticationSessionModel;

/**
 * #1187 U7.3 (ADR-041): the last step of the browser forms — signing in again with every credential
 * starts the maximum lifespan of the SSO session over.
 *
 * <p>Keycloak keeps the start time of an existing session even for {@code prompt=login}, so a user
 * who renews before the maximum lifespan ends would still be cut off at the same minute. This step
 * must stay behind the password (and OTP) forms of the same flow; it checks the password form itself,
 * so a cookie alone never renews. With a required action waiting (a new password, OTP set-up) nothing
 * is renewed: those pages come after this step and the user may leave them unfinished.
 *
 * <p>Keycloak refuses refresh tokens issued before the session started, so the other apps on this
 * SSO session (Console, D-Phone on this computer) must sign in again — silently, from the cookie. They
 * would have lost the session at the maximum lifespan anyway, and then would have needed the password.
 */
public class ReauthenticationRenewsSession implements Authenticator {

  private static final String PASSWORD_FORM = "auth-username-password-form";

  static final ReauthenticationRenewsSession SINGLETON = new ReauthenticationRenewsSession();

  @Override
  public void authenticate(AuthenticationFlowContext context) {
    if (passwordGiven(context) && !actionsWaiting(context)) renew(context);
    context.success();
  }

  private static boolean passwordGiven(AuthenticationFlowContext context) {
    RealmModel realm = context.getRealm();
    return context.getAuthenticationSession().getExecutionStatus().entrySet().stream()
        .filter(
            entry -> entry.getValue() == AuthenticationSessionModel.ExecutionStatus.SUCCESS)
        .map(entry -> realm.getAuthenticationExecutionById(entry.getKey()))
        .anyMatch(
            execution -> execution != null && PASSWORD_FORM.equals(execution.getAuthenticator()));
  }

  /**
   * Asks Keycloak for the page it would show after the forms: an action already set on the user, one it only finds now (an
   * expired password, an unverified email), one the app asked for (kc_action) or a consent.
   */
  private static boolean actionsWaiting(AuthenticationFlowContext context) {
    return AuthenticationManager.nextRequiredAction(
            context.getSession(),
            context.getAuthenticationSession(),
            context.getHttpRequest(),
            context.getEvent())
        != null;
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
    clients.forEach(ReauthenticationRenewsSession::restart);
  }

  /**
   * Restarting a client session drops its notes, among them the issuer Keycloak puts in refreshed tokens. Keycloak
   * forgives one second, so an app that refreshed just before the renewal keeps its token — and would get unusable
   * ones from then on. Keep every note but those the restart sets itself (the new start times).
   */
  private static void restart(AuthenticatedClientSessionModel client) {
    Map<String, String> before = Map.copyOf(client.getNotes());
    client.restartClientSession();
    Map<String, String> after = Map.copyOf(client.getNotes());
    before.forEach(
        (name, value) -> {
          if (!after.containsKey(name)) client.setNote(name, value);
        });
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
