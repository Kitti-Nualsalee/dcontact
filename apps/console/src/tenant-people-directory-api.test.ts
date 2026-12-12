import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { peopleDirectoryAccount } from './tenant-people/directory-api.js';

const row = (role: unknown) => ({
  id: randomUUID(),
  displayName: 'Person',
  email: 'person@example.com',
  username: 'person@example.com',
  role,
  configRevision: 1,
  accountState: 'ACTIVE',
  provisioningState: 'PROVISIONED',
  activationState: 'ACTIVATED',
  teamId: null,
  extensionRef: '1104',
  operationId: null,
  commandId: null,
});

test('#1164 the directory reads every People role, an employee included', () => {
  for (const role of ['AGENT', 'SUPERVISOR', 'ADMIN', 'EMPLOYEE'])
    assert.equal(peopleDirectoryAccount(row(role)).role, role);
});

test('#1164 an unknown role is still refused', () => {
  for (const role of ['agent', 'PLATFORM_ADMIN', null])
    assert.throws(() => peopleDirectoryAccount(row(role)));
});
