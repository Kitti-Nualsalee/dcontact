import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  FreeSwitchDirectoryController,
  configuredAgentSipCredentialService,
  DatabaseAgentSipCredentialService,
  parseSipTestCustomers,
  parseTurnRelay,
  testCustomerDialString,
  turnCredential,
  type AgentSipCredentialService,
} from './agent-sip-credentials.js';
import { createHmac } from 'node:crypto';

test('the FreeSWITCH directory returns XML only for credentials the service confirms and escapes people data', async () => {
  let authorization: string | undefined;
  const service: AgentSipCredentialService = {
    issue: async () => {
      throw new Error('not used');
    },
    authenticateDirectoryRequest: (value) => {
      authorization = value;
      return 'fs-local';
    },
    directory: async (input) => ({
      ...input,
      a1Hash: '0123456789abcdef0123456789abcdef',
      displayName: 'Agent <One>',
      workSessionLeaseId: 'ca6103cd-23d1-4efb-9df9-7e9d984e6eb4',
    }),
  };
  const controller = new FreeSwitchDirectoryController(service);
  let status = 0;
  let body = '';
  const response = {
    writeHead: (nextStatus: number) => {
      status = nextStatus;
      return response;
    },
    end: (value: string) => {
      body = value;
      return response;
    },
  } as unknown as ServerResponse;

  await controller.directory(
    { headers: { authorization: 'Basic credential' } } as IncomingMessage,
    { section: 'directory', user: '1000', domain: 'tenant.voice.test' },
    response,
  );

  assert.equal(authorization, 'Basic credential');
  assert.equal(status, 200);
  assert.match(body, /<domain name="tenant\.voice\.test">/);
  assert.match(body, /<param name="a1-hash" value="0123456789abcdef0123456789abcdef"\/>/);
  assert.match(body, /Agent &lt;One&gt;/);
  assert.doesNotMatch(body, /Agent <One>/);
});

test('the FreeSWITCH directory returns a not-found document when the lookup is not a directory', async () => {
  const service: AgentSipCredentialService = {
    issue: async () => {
      throw new Error('not used');
    },
    authenticateDirectoryRequest: () => 'fs-local',
    directory: async () => {
      throw new Error('must not query');
    },
  };
  const controller = new FreeSwitchDirectoryController(service);
  let body = '';
  const response = {
    writeHead: () => response,
    end: (value: string) => {
      body = value;
      return response;
    },
  } as unknown as ServerResponse;

  await controller.directory(
    { headers: { authorization: 'Basic credential' } } as IncomingMessage,
    { section: 'dialplan', user: '1000', domain: 'tenant.voice.test' },
    response,
  );

  assert.match(body, /<result status="not found"\/>/);
});

function directoryHarness(service: AgentSipCredentialService) {
  const controller = new FreeSwitchDirectoryController(service);
  let body = '';
  const response = {
    writeHead: () => response,
    end: (value: string) => {
      body = value;
      return response;
    },
  } as unknown as ServerResponse;
  return async (request: Record<string, unknown>) => {
    await controller.directory(
      { headers: { authorization: 'Basic credential' } } as IncomingMessage,
      request,
      response,
    );
    return body;
  };
}

test('SIP_TEST_CUSTOMERS accepts only 1xxx numbers with a known behavior', () => {
  assert.deepEqual(
    [...parseSipTestCustomers(' 1990:answer, 1991:noanswer,1992:busy ')],
    [
      ['1990', 'answer'],
      ['1991', 'noanswer'],
      ['1992', 'busy'],
    ],
  );
  assert.equal(parseSipTestCustomers(undefined).size, 0);
  assert.equal(parseSipTestCustomers('').size, 0);
  for (const invalid of [
    '2000:answer',
    '1990:ring',
    '1990',
    '19900:answer',
    '1990:answer,1990:busy',
  ])
    assert.throws(() => parseSipTestCustomers(invalid), /SIP_TEST_CUSTOMERS/);
});

test('SIP_TEST_CUSTOMERS is refused in production', () => {
  assert.throws(
    () =>
      configuredAgentSipCredentialService({} as never, {
        NODE_ENV: 'production',
        FREESWITCH_DIRECTORY_PASSWORD: 'x'.repeat(32),
        SIP_TEST_CUSTOMERS: '1990:answer',
      }),
    /forbidden in production/,
  );
  assert.ok(
    configuredAgentSipCredentialService({} as never, {
      NODE_ENV: 'development',
      SIP_TEST_CUSTOMERS: '1990:answer',
    }),
  );
});

test('a test customer number is a loopback call target, only for a call lookup and never over a signed-in Agent', async () => {
  const lookups: unknown[] = [];
  let agentSignedIn = false;
  const directory = directoryHarness({
    issue: async () => {
      throw new Error('not used');
    },
    authenticateDirectoryRequest: () => 'fs-local',
    directory: async (input) =>
      agentSignedIn
        ? {
            ...input,
            a1Hash: '0123456789abcdef0123456789abcdef',
            displayName: 'Agent',
            workSessionLeaseId: 'ca6103cd-23d1-4efb-9df9-7e9d984e6eb4',
          }
        : null,
    testCustomer: async (input) => {
      lookups.push(input);
      return input.extension === '1990' && input.sipDomain === 'tenant.voice.test'
        ? 'answer'
        : null;
    },
  });
  const call = { section: 'directory', action: 'user_call', domain: 'tenant.voice.test' };

  const answered = await directory({ ...call, user: '1990' });
  assert.match(answered, /<domain name="tenant\.voice\.test">/);
  assert.match(answered, /<user id="1990">/);
  assert.match(
    answered,
    /<param name="dial-string" value="\{dcontact_test_customer=answer\}loopback\/1990\/dcontact-test-customer"\/>/,
  );
  // nobody holds the password behind the hash: two lookups give different hashes
  const hash = (value: string) => /name="a1-hash" value="([0-9a-f]{32})"/.exec(value)?.[1];
  assert.ok(hash(answered));
  assert.notEqual(hash(answered), hash(await directory({ ...call, user: '1990' })));

  // a REGISTER/INVITE authentication lookup never sees a test customer
  for (const action of ['sip_auth', 'reverse-auth-lookup', undefined]) {
    const before = lookups.length;
    assert.match(await directory({ ...call, action, user: '1990' }), /status="not found"/);
    assert.equal(lookups.length, before);
  }
  assert.match(await directory({ ...call, user: '1991' }), /status="not found"/);
  assert.match(
    await directory({ ...call, user: '1990', domain: 'other.voice.test' }),
    /status="not found"/,
  );

  agentSignedIn = true;
  const agent = await directory({ ...call, user: '1990' });
  assert.match(agent, /value="0123456789abcdef0123456789abcdef"/);
  assert.doesNotMatch(agent, /loopback/);
});

test('the callback acceptance fixture dials test customers with the same dial-string as the API', () => {
  // tests run from apps/api (package script)
  const fixture = readFileSync(
    resolve(process.cwd(), '../../scripts/fixtures/callback-freeswitch.xml'),
    'utf8',
  );
  for (const [extension, behavior] of [
    ['1990', 'answer'],
    ['1992', 'busy'],
  ] as const)
    assert.ok(fixture.includes(`value="${testCustomerDialString(extension, behavior)}"`));
});

test('the service answers a test customer only for a configured number on an existing tenant SIP domain', async () => {
  const domains: unknown[] = [];
  const held = new Set<string>();
  const tx = {
    $executeRaw: async () => 0,
    $executeRawUnsafe: async () => 0,
    $queryRaw: async () => [],
    user: {
      findFirst: async (query: { where: { tenantId: string; extension: string } }) =>
        held.has(query.where.extension) ? { id: 'user' } : null,
    },
  };
  const database = {
    tenant: {
      findUnique: async (query: { where: { sipDomain: string } }) => {
        domains.push(query.where.sipDomain);
        return query.where.sipDomain === 'tenant.voice.test' ? { id: 'tenant' } : null;
      },
    },
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  };
  const service = new DatabaseAgentSipCredentialService(
    database as never,
    [],
    [],
    () => new Date(),
    undefined,
    parseSipTestCustomers('1990:answer,1992:busy'),
  );
  assert.equal(
    await service.testCustomer({ extension: '1990', sipDomain: 'tenant.voice.test' }),
    'answer',
  );
  assert.equal(
    await service.testCustomer({ extension: '1992', sipDomain: 'tenant.voice.test' }),
    'busy',
  );
  assert.equal(
    await service.testCustomer({ extension: '1990', sipDomain: 'nobody.voice.test' }),
    null,
  );
  assert.equal(
    await service.testCustomer({ extension: '1001', sipDomain: 'tenant.voice.test' }),
    null,
  );
  // an unconfigured number does not even look up the tenant
  assert.deepEqual(domains, ['tenant.voice.test', 'tenant.voice.test', 'nobody.voice.test']);
  // a number a user of the tenant holds (even one not signed in) is never answered as a test customer
  held.add('1990');
  assert.equal(
    await service.testCustomer({ extension: '1990', sipDomain: 'tenant.voice.test' }),
    null,
  );
  assert.equal(
    await service.testCustomer({ extension: '1992', sipDomain: 'tenant.voice.test' }),
    'busy',
  );
});

test('the dial-string asks for INFO DTMF only for a device that sends tones that way', async () => {
  const lookup = (dtmfInfo: boolean | undefined): AgentSipCredentialService => ({
    issue: async () => {
      throw new Error('not used');
    },
    authenticateDirectoryRequest: () => 'fs-local',
    directory: async (input) => ({
      ...input,
      a1Hash: '0123456789abcdef0123456789abcdef',
      displayName: 'Agent',
      workSessionLeaseId: 'ca6103cd-23d1-4efb-9df9-7e9d984e6eb4',
      ...(dtmfInfo === undefined ? {} : { dtmfInfo }),
    }),
  });
  const request = { section: 'directory', user: '1000', domain: 'tenant.voice.test' };
  const phone = await directoryHarness(lookup(true))(request);
  assert.match(phone, /presence_id=\$\{dialed_user\}@\$\{dialed_domain\}:dtmf_type=info\}/);
  for (const other of [false, undefined])
    assert.doesNotMatch(await directoryHarness(lookup(other))(request), /dtmf_type/);
});

const TURN_SECRET = 'a'.repeat(40);

test("a TURN credential is coturn's time-limited pair for the lease", () => {
  const now = new Date('2026-12-03T00:00:00.000Z');
  const leaseId = 'ca6103cd-23d1-4efb-9df9-7e9d984e6eb4';
  const credential = turnCredential(
    { urls: ['turn:turn.example.test:3478?transport=udp'], secret: TURN_SECRET, ttlSeconds: 3600 },
    leaseId,
    now,
  );
  const expiry = Math.floor(now.getTime() / 1000) + 3600;
  assert.equal(credential.username, `${expiry}:${leaseId}`);
  assert.equal(
    credential.credential,
    createHmac('sha1', TURN_SECRET).update(credential.username).digest('base64'),
  );
  assert.deepEqual(credential.urls, ['turn:turn.example.test:3478?transport=udp']);
});

test('the TURN relay settings are all or nothing and checked', () => {
  assert.equal(parseTurnRelay({}), undefined);
  assert.deepEqual(
    parseTurnRelay({
      SIP_TURN_URLS: 'turn:1.2.3.4:3478, turn:1.2.3.4:3478?transport=tcp',
      SIP_TURN_SECRET: TURN_SECRET,
    }),
    {
      urls: ['turn:1.2.3.4:3478', 'turn:1.2.3.4:3478?transport=tcp'],
      secret: TURN_SECRET,
      ttlSeconds: 86_400,
    },
  );
  for (const environment of [
    { SIP_TURN_URLS: 'turn:1.2.3.4:3478' },
    { SIP_TURN_SECRET: TURN_SECRET },
    { SIP_TURN_URLS: 'turn:1.2.3.4:3478', SIP_TURN_SECRET: 'short' },
    { SIP_TURN_URLS: 'https://1.2.3.4', SIP_TURN_SECRET: TURN_SECRET },
    {
      SIP_TURN_URLS: 'turn:1.2.3.4:3478',
      SIP_TURN_SECRET: TURN_SECRET,
      SIP_TURN_TTL_SECONDS: '600',
    },
  ])
    assert.throws(() => parseTurnRelay(environment));
});

test('a mobile device gets the public WSS address and every lease carries a fresh TURN credential', async () => {
  const leaseId = 'ca6103cd-23d1-4efb-9df9-7e9d984e6eb4';
  const kinds = new Map([
    ['11111111-1111-4111-8111-111111111111', 'mobile'],
    ['22222222-2222-4222-8222-222222222222', 'desktop'],
  ]);
  const tx = {
    $executeRaw: async () => 0,
    $executeRawUnsafe: async () => 0,
    $queryRaw: async () => [],
    agentWorkSessionLease: {
      findFirst: async () => ({
        id: leaseId,
        expiresAt: new Date(Date.now() + 60_000),
        voiceDeviceId: null,
      }),
    },
    interaction: { count: async () => 0 },
    voiceTransfer: { findFirst: async () => null },
    user: {
      findFirst: async () => ({ extension: '1001', tenant: { sipDomain: 'tenant.voice.test' } }),
    },
    agentSipCredential: { findUnique: async () => null, upsert: async () => ({}) },
    agentVoiceDevice: {
      findFirst: async (query: { where: { id: string } }) => {
        const kind = kinds.get(query.where.id);
        return kind ? { kind } : null;
      },
    },
  };
  const database = {
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  };
  const service = new DatabaseAgentSipCredentialService(
    database as never,
    [
      {
        telephonyNodeId: 'fs-solo',
        wssUrl: 'wss://workspace.example.test/sip-ws',
        publicWssUrl: 'wss://phone.example.test/sip-ws',
        directoryPassword: 'p'.repeat(16),
      },
    ],
    [{ urls: ['stun:stun.example.test:3478'] }],
    () => new Date('2026-12-03T00:00:00.000Z'),
    () => 'secret-password',
    new Map(),
    { urls: ['turn:turn.example.test:3478'], secret: TURN_SECRET, ttlSeconds: 600 },
  );
  // vary the device while the lease mock stays the same: the service reads the device kind, not the lease
  const issue = (voiceDeviceId?: string | null) =>
    service.issue({
      tenantId: 'tenant',
      userId: 'user',
      workSessionLeaseId: leaseId,
      ...(voiceDeviceId === undefined ? {} : { voiceDeviceId }),
    });
  tx.agentWorkSessionLease.findFirst = async () => ({
    id: leaseId,
    expiresAt: new Date(Date.now() + 60_000),
    voiceDeviceId: '11111111-1111-4111-8111-111111111111' as never,
  });
  const mobile = await issue('11111111-1111-4111-8111-111111111111');
  assert.equal(mobile.wssUrl, 'wss://phone.example.test/sip-ws');
  assert.equal(mobile.iceServers.length, 2);
  assert.deepEqual(mobile.iceServers[0], { urls: ['stun:stun.example.test:3478'] });
  assert.equal(
    mobile.iceServers[1]!.username,
    `${Date.parse('2026-12-03T00:00:00.000Z') / 1000 + 600}:${leaseId}`,
  );

  tx.agentWorkSessionLease.findFirst = async () => ({
    id: leaseId,
    expiresAt: new Date(Date.now() + 60_000),
    voiceDeviceId: '22222222-2222-4222-8222-222222222222' as never,
  });
  assert.equal(
    (await issue('22222222-2222-4222-8222-222222222222')).wssUrl,
    'wss://workspace.example.test/sip-ws',
  );
  tx.agentWorkSessionLease.findFirst = async () => ({
    id: leaseId,
    expiresAt: new Date(Date.now() + 60_000),
    voiceDeviceId: null,
  });
  const browser = await issue(null);
  assert.equal(browser.wssUrl, 'wss://workspace.example.test/sip-ws');
  assert.equal(browser.iceServers.length, 2);
});
