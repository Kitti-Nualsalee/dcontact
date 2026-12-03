import assert from 'node:assert/strict';
import test from 'node:test';
import { withOwnedIdentityFields } from './keycloak-identity-profile.mjs';

/** The default declarative user profile of Keycloak 26 (the parts that matter here) */
function defaultProfile() {
  return {
    unmanagedAttributePolicy: 'ADMIN_EDIT',
    attributes: [
      { name: 'username', permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] } },
      {
        name: 'email',
        displayName: '${email}',
        validations: { email: {}, length: { max: 255 } },
        required: { roles: ['user'] },
        permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] },
      },
      {
        name: 'firstName',
        required: { roles: ['admin', 'user'] },
        permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] },
      },
      {
        name: 'lastName',
        displayName: '${lastName}',
        validations: { length: { max: 255 } },
        required: { roles: ['admin', 'user'] },
        permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] },
      },
      { name: 'tenant_id', permissions: { view: ['admin'], edit: ['admin'] } },
    ],
    groups: [{ name: 'user-metadata' }],
  };
}

const byName = (profile, name) => profile.attributes.find((attribute) => attribute.name === name);

test('email becomes admin-only to edit and stays required and visible to the user', () => {
  const next = withOwnedIdentityFields(defaultProfile());
  const email = byName(next, 'email');
  assert.deepEqual(email.permissions, { view: ['admin', 'user'], edit: ['admin'] });
  assert.deepEqual(email.required, { roles: ['user'] });
  assert.deepEqual(email.validations, { email: {}, length: { max: 255 } });
});

test('lastName is no longer required but keeps its other settings', () => {
  const lastName = byName(withOwnedIdentityFields(defaultProfile()), 'lastName');
  assert.equal('required' in lastName, false);
  assert.deepEqual(lastName.validations, { length: { max: 255 } });
  assert.deepEqual(lastName.permissions, { view: ['admin', 'user'], edit: ['admin', 'user'] });
});

test('other attributes, groups and the unmanaged attribute policy are kept as they are', () => {
  const before = defaultProfile();
  const next = withOwnedIdentityFields(before);
  assert.deepEqual(byName(next, 'firstName'), byName(before, 'firstName'));
  assert.deepEqual(byName(next, 'tenant_id'), byName(before, 'tenant_id'));
  assert.deepEqual(next.groups, before.groups);
  assert.equal(next.unmanagedAttributePolicy, 'ADMIN_EDIT');
  assert.deepEqual(
    next.attributes.map((attribute) => attribute.name),
    before.attributes.map((attribute) => attribute.name),
  );
});

test('a profile that already matches is returned as the same object (no PUT needed)', () => {
  const once = withOwnedIdentityFields(defaultProfile());
  assert.equal(withOwnedIdentityFields(once), once);
});

test('a profile without attributes is refused', () => {
  assert.throws(() => withOwnedIdentityFields({}), /no attributes/);
});
