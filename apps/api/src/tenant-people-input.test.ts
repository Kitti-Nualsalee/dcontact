import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpException } from '@nestjs/common';
import { normalizePeopleCreate, peopleCreateDigest } from './tenant-people-input.js';

const commandId = '10a1d4f0-35f4-477a-922d-e3b527b612b0';
const teamId = '10a1d4f0-35f4-477a-922d-e3b527b612b1';
const input = {
  commandId,
  teamId,
  displayName: 'Test Team',
  email: 'Agent@EXAMPLE.TEST',
  role: 'AGENT',
  extension: '1104',
};

function invalid(value: unknown, field: string) {
  assert.throws(
    () => normalizePeopleCreate(value),
    (error: unknown) => {
      assert.ok(error instanceof HttpException);
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), { code: 'VALIDATION_FAILED', field });
      return true;
    },
  );
}

test('normalize create keeps the local-part and derives the username from the email only', () => {
  const result = normalizePeopleCreate({ ...input, displayName: '  Test   Team  ' });
  assert.equal(result.displayName, 'Test Team');
  assert.equal(result.email, 'Agent@example.test');
  assert.equal(result.username, result.email);
  assert.equal(result.teamId, teamId);
});

test('email uses IDNA lowercase and trailing-dot normalization like the first-admin', () => {
  assert.equal(
    normalizePeopleCreate({ ...input, email: 'Agent@BÜCHER.TEST.' }).email,
    'Agent@xn--bcher-kva.test',
  );
});

test('the digest of the normalized payload does not change with field order/commandId/whitespace', () => {
  const normalized = normalizePeopleCreate(input);
  const equivalent = normalizePeopleCreate({
    extension: '1104',
    role: 'AGENT',
    email: ' Agent@example.test ',
    displayName: ' Test  Team ',
    teamId: teamId.toUpperCase(),
    commandId: '10a1d4f0-35f4-477a-922d-e3b527b612b2',
  });
  assert.equal(peopleCreateDigest(normalized), peopleCreateDigest(equivalent));
  assert.notEqual(
    peopleCreateDigest(normalized),
    peopleCreateDigest(
      normalizePeopleCreate({
        ...input,
        extension: '1105',
      }),
    ),
  );
  assert.notEqual(
    peopleCreateDigest(normalized),
    peopleCreateDigest(
      normalizePeopleCreate({
        ...input,
        email: 'agent@example.test',
      }),
    ),
  );
});

test('accepts the domain roles and an extension only for AGENT and EMPLOYEE', () => {
  for (const role of ['SUPERVISOR', 'ADMIN']) {
    assert.equal(normalizePeopleCreate({ ...input, role, extension: null }).extension, null);
    const { extension, ...withoutExtension } = input;
    assert.equal(normalizePeopleCreate({ ...withoutExtension, role }).extension, null);
    invalid({ ...input, role }, 'extension');
  }
  // #1164: an employee dials from the Phone page by extension, so it needs one like an Agent
  assert.equal(normalizePeopleCreate({ ...input, role: 'EMPLOYEE' }).extension, '1104');
  invalid({ ...input, role: 'EMPLOYEE', extension: null }, 'extension');
  for (const role of ['agent', 'employee', 'PLATFORM_ADMIN', 'SERVICE', null])
    invalid({ ...input, role }, 'role');
  for (const extension of [null, undefined, 1104, ' 1104', '104', '1234567', '١١٠٤']) {
    invalid({ ...input, extension }, 'extension');
  }
});

test('does not accept identity/authority/credential/unknown attributes from the browser', () => {
  for (const field of [
    'tenantId',
    'userId',
    'username',
    'isActive',
    'password',
    'realmRoles',
    'attributes',
    'keycloakId',
    'dc_identity_class',
    '__proto__',
  ]) {
    invalid({ ...input, [field]: 'injected' }, 'body');
  }
  for (const value of [null, [], 'create', 12]) invalid(value, 'body');
});

test('the name uses Unicode codepoints 1–120 and rejects control characters before collapsing whitespace', () => {
  assert.equal(
    normalizePeopleCreate({ ...input, displayName: '😀'.repeat(120) }).displayName.length,
    240,
  );
  for (const displayName of ['', ' ', '😀'.repeat(121), 'Name\nNew', 'Name\tNew', 'Name\x00New']) {
    invalid({ ...input, displayName }, 'displayName');
  }
});

test('email rejects malformed/controls/URL/over-length without returning the payload', () => {
  invalid({ ...input, email: 'Agent\u200b@example.test' }, 'email');
  invalid({ ...input, displayName: 'Agent\u200b' }, 'displayName');
  for (const email of [
    'a b@example.test',
    'a@@example.test',
    'a@example',
    'a@example.test/path',
    'a@example.test:443',
    'a\u0000b@example.test',
    `${'a'.repeat(65)}@example.test`,
    `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.test`,
  ]) {
    invalid({ ...input, email }, 'email');
  }
});

test('team and command must be UUIDs; canonical is lowercase', () => {
  assert.equal(
    normalizePeopleCreate({ ...input, commandId: commandId.toUpperCase() }).commandId,
    commandId,
  );
  for (const field of ['teamId', 'commandId']) {
    for (const value of [undefined, '', 'wrong', 123]) invalid({ ...input, [field]: value }, field);
  }
});
