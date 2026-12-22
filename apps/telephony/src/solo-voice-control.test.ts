import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSoloTestNumbers, runSoloVoiceControl } from './solo-voice-control.js';

const tenantId = '00000000-0000-4000-8000-000000000001';
const environment = {
  tenantId,
  nodeId: 'fs-solo',
  testCustomers: '1990:answer,1991:noanswer,1992:busy',
  runtimeEnabled: true,
};

function fixture(
  initial: { state?: string; killed?: boolean; lifecycle?: string; failAllow?: boolean } = {},
) {
  const calls: unknown[][] = [];
  const created: string[] = [];
  let state = initial.state;
  const identities = new Map<string, string>([['1990', 'identity-1990']]);
  const transaction = {
    $executeRawUnsafe: async () => undefined,
    dlVoiceScopeGate: {
      findFirst: async () =>
        state
          ? { businessState: state, killed: initial.killed ?? false, technicalSwitchOn: false }
          : null,
    },
    contactIdentity: {
      findFirst: async ({ where }: { where: { value: string } }) => {
        const id = identities.get(where.value);
        return id ? { id, value: where.value } : null;
      },
    },
    contact: {
      create: async ({ data }: { data: { identities: { create: { value: string } } } }) => {
        const value = data.identities.create.value;
        created.push(value);
        return { identities: [{ id: `identity-${value}`, value }] };
      },
    },
    user: {
      findMany: async () => [
        { id: 'agent-a', extension: '1000' },
        { id: 'agent-b', extension: '1001' },
        { id: 'agent-clash', extension: '1990' },
        { id: 'agent-external', extension: 'x100' },
      ],
    },
  };
  const database = {
    tenant: {
      findUnique: async () => ({ slug: 'demo', lifecycleStatus: initial.lifecycle ?? 'ACTIVE' }),
    },
    $transaction: async (work: (transaction: object) => Promise<unknown>) => work(transaction),
  };
  const control = {
    ensureScope: async () => ({ businessState: state ?? 'DISABLED' }),
    setTechnicalSwitch: async (_scope: unknown, enabled: boolean) =>
      calls.push(['switch', enabled]),
    advanceState: async (_scope: unknown, next: string) => {
      calls.push(['advance', next]);
      state = next;
      return { businessState: next };
    },
    configureCaps: async () => calls.push(['caps']),
    allow: async (input: {
      agentUserId: string;
      targetIdentityId: string;
      validUntil: Date;
      validFrom: Date;
    }) =>
      initial.failAllow
        ? Promise.reject(new Error('allow failed'))
        : calls.push([
            'allow',
            input.agentUserId,
            input.targetIdentityId,
            input.validUntil.getTime() - input.validFrom.getTime(),
          ]),
  };
  const run = (
    args: string[],
    overrides: Partial<typeof environment> & {
      nodeEnv?: string;
      voiceTargetDialTemplate?: string;
    } = {},
  ) =>
    runSoloVoiceControl(
      database as never,
      args,
      { ...environment, ...overrides },
      control as never,
      new Date('2026-12-19T10:00:00.000Z'),
    );
  return { calls, created, run, setState: (value: string) => (state = value) };
}

test('on prepares the sandbox, creates missing test customers, allowlists agents x sandbox numbers and flips the switch last', async () => {
  const { calls, created, run } = fixture();
  const result = await run(['on', 'operator:solo']);
  assert.equal(result.status, 'SANDBOX_ENABLED');
  assert.deepEqual(created, ['1991', '1992']);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'advance'),
    [
      ['advance', 'DRY_RUN'],
      ['advance', 'SANDBOX'],
    ],
  );
  const allowed = calls.filter((call) => call[0] === 'allow');
  // two valid agents (1990 clashes with a customer number, x100 is not a sandbox extension) x three numbers
  assert.equal(allowed.length, 6);
  assert.ok(allowed.every((call) => call[3] === 24 * 3_600_000));
  assert.deepEqual(calls[0], ['switch', false]);
  assert.deepEqual(calls[calls.length - 1], ['switch', true]);
  assert.equal(calls.filter((call) => call[0] === 'switch' && call[1] === true).length, 1);
});

test('on is repeatable and takes a bounded allowlist length', async () => {
  const { calls, run } = fixture({ state: 'SANDBOX' });
  await run(['on', 'operator:solo', '72']);
  assert.equal(calls.filter((call) => call[0] === 'advance').length, 0);
  assert.equal(calls.find((call) => call[0] === 'allow')?.[3], 72 * 3_600_000);
  await assert.rejects(run(['on', 'operator:solo', '0']), /ARGUMENTS_INVALID/);
  await assert.rejects(run(['on', 'operator:solo', '169']), /ARGUMENTS_INVALID/);
});

test('off only turns the technical switch off and status changes nothing', async () => {
  const { calls, run } = fixture({ state: 'SANDBOX' });
  assert.equal((await run(['off', 'operator:solo'])).status, 'DISABLED');
  assert.deepEqual(calls, [['switch', false]]);
  calls.length = 0;
  const status = await run(['status']);
  assert.equal(status.status, undefined);
  assert.equal((status as { businessState: string }).businessState, 'SANDBOX');
  assert.equal(calls.length, 0);
});

test('refuses any scope that is not the Solo node, a pilot or killed gate, production and bad arguments', async () => {
  const { calls, run } = fixture();
  await assert.rejects(
    run(['on', 'operator:solo'], { nodeId: 'e1-uat-sandbox' }),
    /SOLO_SCOPE_REQUIRED/,
  );
  await assert.rejects(run(['on', 'operator:solo'], { nodeId: 'fs-local' }), /SOLO_SCOPE_REQUIRED/);
  await assert.rejects(run(['on', 'operator:solo'], { tenantId: 'demo' }), /SOLO_SCOPE_REQUIRED/);
  await assert.rejects(
    run(['on', 'operator:solo'], { nodeEnv: 'production' }),
    /SOLO_SCOPE_REQUIRED/,
  );
  await assert.rejects(run(['on', 'someone']), /ARGUMENTS_INVALID/);
  await assert.rejects(run(['on']), /ARGUMENTS_INVALID/);
  await assert.rejects(run(['status', 'extra']), /ARGUMENTS_INVALID/);
  await assert.rejects(run(['prepare', 'operator:solo']), /ARGUMENTS_INVALID/);
  await assert.rejects(
    run(['on', 'operator:solo'], { testCustomers: '' }),
    /TEST_CUSTOMERS_REQUIRED/,
  );
  await assert.rejects(
    run(['on', 'operator:solo'], { testCustomers: '1990:answer,0812345678:answer' }),
    /TEST_CUSTOMERS_REQUIRED/,
  );
  fixture({ state: 'CAPPED_PILOT' });
  assert.equal(calls.length, 0);
  const pilot = fixture({ state: 'CAPPED_PILOT' });
  await assert.rejects(pilot.run(['on', 'operator:solo']), /SANDBOX_SCOPE_REQUIRED/);
  const killed = fixture({ state: 'SANDBOX', killed: true });
  await assert.rejects(killed.run(['on', 'operator:solo']), /SANDBOX_SCOPE_REQUIRED/);
  await assert.rejects(
    fixture({ lifecycle: 'SUSPENDED' }).run(['on', 'operator:solo']),
    /TENANT_REQUIRED/,
  );
  assert.equal(pilot.calls.length + killed.calls.length, 0);
});

test('on refuses a custom voice target dial template but off and status still work', async () => {
  const { calls, run } = fixture({ state: 'SANDBOX' });
  await assert.rejects(
    run(['on', 'operator:solo'], { voiceTargetDialTemplate: 'sofia/gw/{extension}' }),
    /SOLO_DIAL_TEMPLATE_FORBIDDEN/,
  );
  assert.equal(calls.length, 0);
  await run(['off', 'operator:solo'], { voiceTargetDialTemplate: 'sofia/gw/{extension}' });
  await run(['status'], { voiceTargetDialTemplate: 'sofia/gw/{extension}' });
  await run(['on', 'operator:solo'], { voiceTargetDialTemplate: '  ' });
});

test('a failure while preparing leaves the switch off', async () => {
  const failing = fixture({ state: 'SANDBOX', failAllow: true });
  await assert.rejects(failing.run(['on', 'operator:solo']), /allow failed/);
  assert.deepEqual(
    failing.calls.filter((call) => call[0] === 'switch'),
    [['switch', false]],
  );
});

test('only sandbox numbers are accepted from SIP_TEST_CUSTOMERS', () => {
  assert.deepEqual(parseSoloTestNumbers('1990:answer, 1991:noanswer,1990:busy'), ['1990', '1991']);
  assert.throws(() => parseSoloTestNumbers(undefined), /TEST_CUSTOMERS_REQUIRED/);
  assert.throws(() => parseSoloTestNumbers('19900:answer'), /TEST_CUSTOMERS_REQUIRED/);
});
