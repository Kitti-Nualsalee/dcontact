/**
 * #1125: the realm user profile fields that D-Contact owns, not the person signing in
 *
 * - `email`: People / the control plane set it when they invite someone; the invitee or the account console must not
 *   change it, or the Keycloak identity no longer matches the email the Admin invited and the app stored
 * - `lastName`: D-Contact keeps one display name (stored in `firstName`); a required `lastName` made Keycloak add an
 *   "update account information" page to every invitation and refuse the direct grant ("Account is not fully set up")
 *
 * Pure and idempotent: returns the profile unchanged (same object) when it already matches
 */
export const ADMIN_ONLY_EDIT = Object.freeze(['admin']);

export function withOwnedIdentityFields(profile) {
  if (!profile || !Array.isArray(profile.attributes))
    throw new Error('the realm user profile has no attributes');
  let changed = false;
  const attributes = profile.attributes.map((attribute) => {
    if (attribute.name === 'email') {
      const edit = attribute.permissions?.edit ?? [];
      if (edit.length === 1 && edit[0] === 'admin') return attribute;
      changed = true;
      return {
        ...attribute,
        permissions: {
          ...attribute.permissions,
          view: attribute.permissions?.view ?? ['admin', 'user'],
          edit: [...ADMIN_ONLY_EDIT],
        },
      };
    }
    if (attribute.name === 'lastName' && attribute.required !== undefined) {
      changed = true;
      const { required: _required, ...optional } = attribute;
      return optional;
    }
    return attribute;
  });
  return changed ? { ...profile, attributes } : profile;
}
