import assert from 'node:assert/strict';
import test from 'node:test';
import {
  c360BindingCaller,
  c360WorkspaceClientId,
  isMobileCaller,
  mobileCustomerEntitled,
} from './customer-360-work-mobile.js';

const caller = (clientId: string) => ({
  issuer: 'https://idp.test/realms/dcontact',
  subject: 'user-1',
  clientId,
  tenantSlug: 'demo',
});

test('only the dphone-mobile client is treated as the phone', () => {
  assert.equal(isMobileCaller(caller('dphone-mobile')), true);
  for (const other of ['agent-desktop', 'dphone-desktop', 'dphone-embedded', 'dcontact-console'])
    assert.equal(isMobileCaller(caller(other)), false);
});

test('the phone is checked against the Workspace binding; every other client keeps its own', () => {
  const previous = process.env.C360_WORK_WORKSPACE_CLIENT_ID;
  try {
    delete process.env.C360_WORK_WORKSPACE_CLIENT_ID;
    assert.equal(c360WorkspaceClientId(), 'agent-desktop');
    assert.deepEqual(c360BindingCaller(caller('dphone-mobile')), caller('agent-desktop'));
    assert.deepEqual(c360BindingCaller(caller('dphone-desktop')), caller('dphone-desktop'));
    process.env.C360_WORK_WORKSPACE_CLIENT_ID = 'workspace-x';
    assert.equal(c360BindingCaller(caller('dphone-mobile')).clientId, 'workspace-x');
  } finally {
    if (previous === undefined) delete process.env.C360_WORK_WORKSPACE_CLIENT_ID;
    else process.env.C360_WORK_WORKSPACE_CLIENT_ID = previous;
  }
});

test('the entitlement is off unless the plan says exactly true', () => {
  assert.equal(mobileCustomerEntitled({ module_dphone_customer: true }), true);
  for (const value of [
    undefined,
    null,
    [],
    {},
    { module_dphone_customer: 1 },
    { module_dphone_customer: 'true' },
  ])
    assert.equal(mobileCustomerEntitled(value as never), false);
});

test('a phone token of an additional issuer is checked against the primary-issuer binding', () => {
  const env = {
    KEYCLOAK_ISSUER: 'https://idp.test/realms/dcontact',
    KEYCLOAK_ADDITIONAL_ISSUERS: 'https://phone.test/auth/realms/dcontact',
  };
  const phone = { ...caller('dphone-mobile'), issuer: 'https://phone.test/auth/realms/dcontact' };
  assert.deepEqual(c360BindingCaller(phone, env), caller('agent-desktop'));
  // only the phone client maps, and only an accepted alias
  const desktop = { ...caller('agent-desktop'), issuer: 'https://phone.test/auth/realms/dcontact' };
  assert.deepEqual(c360BindingCaller(desktop, env), desktop);
  const stranger = { ...caller('dphone-mobile'), issuer: 'https://other.test/realms/dcontact' };
  assert.equal(c360BindingCaller(stranger, env).issuer, 'https://other.test/realms/dcontact');
});
