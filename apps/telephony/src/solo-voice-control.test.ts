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
type Overrides = Partial<typeof environment> & {
  nodeEnv?: string;
  voiceTargetDialTemplate?: string;
  agentDialTemplate?: string;
  sipDomain?: string;
};

interface Entry {
  id: string;
  agentUserId: string;
  targetIdentityId: string;
  revokedAt: Date | null;
  validUntil: Date;
}

function fixture(
  initial: {
    state?: string;
    killed?: boolean;
    on?: boolean;
    lifecycle?: string;
    sipDomain?: string;
    failAllow?: boolean;
    entries?: Entry[];
    /** runs while `on` is writing the allowlist: a concurrent operator action */
    duringAllow?: () => Promise<void>;
    /** runs right after the first close of `on`, before it reads the scope again */
    afterFirstClose?: () => Promise<void>;
  } = {},
) {
  const calls: unknown[][] = [];
  const created: string[] = [];
  const gate = initial.state
    ? {
        id: 'gate-1',
        businessState: initial.state,
        killed: initial.killed ?? false,
        technicalSwitchOn: initial.on ?? false,
        version: 5,
      }
    : null;
  const entries: Entry[] = initial.entries ?? [];
  let closedOnce = false;
  const identities = new Map<string, string>([['1990', 'identity-1990']]);
  const snapshot = () => ({ ...gate! });
  const transaction = {
    $executeRawUnsafe: async () => undefined,
    dlVoiceScopeGate: {
      findFirst: async () => (gate ? snapshot() : null),
      updateMany: async ({ where }: { where: { version: number } }) => {
        if (!gate || gate.version !== where.version || gate.killed) return { count: 0 };
        gate.technicalSwitchOn = true;
        gate.version += 1;
        calls.push(['switch', true]);
        return { count: 1 };
      },
    },
    dlVoiceAuditEvent: {
      createMany: async ({
        data,
      }: {
        data: Array<{ code: string; actorRef: string; subjectId: string }>;
      }) => {
        for (const row of data) calls.push(['audit', row.code, row.actorRef, row.subjectId]);
      },
    },
    dlVoiceAllowlistEntry: {
      findMany: async ({ where }: { where: { revokedAt?: null; validUntil?: unknown } }) =>
        entries.filter((entry) => (where.revokedAt === null ? entry.revokedAt === null : true)),
      updateMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        for (const entry of entries)
          if (where.id.in.includes(entry.id)) {
            entry.revokedAt = new Date();
            calls.push(['revoke', entry.id]);
          }
      },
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
      findUnique: async () => ({
        lifecycleStatus: initial.lifecycle ?? 'ACTIVE',
        sipDomain: initial.sipDomain ?? 'dcontact.local',
      }),
    },
    $transaction: async (work: (transaction: object) => Promise<unknown>) => work(transaction),
  };
  const bump = () => {
    gate!.version += 1;
    return snapshot();
  };
  const control = {
    ensureScope: async () => {
      if (!gate) throw new Error('fixture: scope is created only when a state is given');
      return snapshot();
    },
    setTechnicalSwitch: async (_scope: unknown, enabled: boolean) => {
      calls.push(['switch', enabled]);
      gate!.technicalSwitchOn = enabled;
      const result = bump();
      if (!enabled && !closedOnce) {
        closedOnce = true;
        await initial.afterFirstClose?.();
      }
      return result;
    },
    advanceState: async (_scope: unknown, next: string) => {
      calls.push(['advance', next]);
      gate!.businessState = next;
      return bump();
    },
    configureCaps: async () => {
      calls.push(['caps']);
      return bump();
    },
    allow: async (input: {
      agentUserId: string;
      targetIdentityId: string;
      validUntil: Date;
      validFrom: Date;
    }) => {
      if (initial.failAllow) throw new Error('allow failed');
      calls.push([
        'allow',
        input.agentUserId,
        input.targetIdentityId,
        input.validUntil.getTime() - input.validFrom.getTime(),
      ]);
      await initial.duringAllow?.();
    },
  };
  const run = (args: string[], overrides: Overrides = {}) =>
    runSoloVoiceControl(
      database as never,
      args,
      { ...environment, ...overrides },
      control as never,
      new Date('2026-12-19T10:00:00.000Z'),
    );
  return { calls, created, run, control, gate: () => gate, entries };
}

test('on prepares the sandbox, creates missing test customers, allowlists agents x sandbox numbers and flips the switch last', async () => {
  const { calls, created, run } = fixture({ state: 'DISABLED' });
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
  assert.deepEqual(calls.filter((call) => call[0] !== 'audit').at(-1), ['switch', true]);
  assert.equal(calls.filter((call) => call[0] === 'switch' && call[1] === true).length, 1);
});

test('on is repeatable, takes a bounded allowlist length and does not advance a ready scope', async () => {
  const { calls, run } = fixture({ state: 'SANDBOX', on: true });
  await run(['on', 'operator:solo', '72']);
  await run(['on', 'operator:solo']);
  assert.equal(calls.filter((call) => call[0] === 'advance').length, 0);
  assert.equal(calls.find((call) => call[0] === 'allow')?.[3], 72 * 3_600_000);
  await assert.rejects(run(['on', 'operator:solo', '0']), /ARGUMENTS_INVALID/);
  await assert.rejects(run(['on', 'operator:solo', '169']), /ARGUMENTS_INVALID/);
});

test('off only turns the technical switch off and status changes nothing, and shows the allowlist expiry', async () => {
  const later = new Date('2026-12-20T10:00:00.000Z');
  const { calls, run } = fixture({
    state: 'SANDBOX',
    on: true,
    entries: [
      {
        id: 'e1',
        agentUserId: 'agent-a',
        targetIdentityId: 'identity-1990',
        revokedAt: null,
        validUntil: later,
      },
    ],
  });
  const status = (await run(['status'])) as {
    allowlistEntries: number;
    allowlistExpiresAt: string;
  };
  assert.equal(status.allowlistEntries, 1);
  assert.equal(status.allowlistExpiresAt, later.toISOString());
  assert.equal(calls.length, 0);
  assert.equal((await run(['off', 'operator:solo'])).status, 'DISABLED');
  assert.deepEqual(calls, [['switch', false]]);
});

test('off works whatever the other environment values are', async () => {
  const { calls, run } = fixture({ state: 'SANDBOX', on: true, sipDomain: 'other.local' });
  const bad = {
    voiceTargetDialTemplate: 'sofia/gw/{extension}',
    agentDialTemplate: 'sofia/gw/{extension}',
    sipDomain: 'elsewhere',
    testCustomers: '',
  };
  assert.equal((await run(['off', 'operator:solo'], bad)).status, 'DISABLED');
  assert.deepEqual(calls, [['switch', false]]);
});

test('refuses any scope that is not the Solo node, production and bad arguments', async () => {
  const { calls, run } = fixture({ state: 'SANDBOX' });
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
  assert.equal(calls.length, 0);
});

test('every unsafe condition makes on refuse and closes an already open gate first', async () => {
  const cases: Array<[string, Overrides, object, RegExp]> = [
    ['empty numbers', { testCustomers: '' }, {}, /TEST_CUSTOMERS_REQUIRED/],
    [
      'non sandbox number',
      { testCustomers: '1990:answer,0812345678:answer' },
      {},
      /TEST_CUSTOMERS_REQUIRED/,
    ],
    ['target template', { voiceTargetDialTemplate: 'sofia/x/{extension}' }, {}, /DIAL_TEMPLATE/],
    ['agent template', { agentDialTemplate: 'sofia/x/{extension}' }, {}, /DIAL_TEMPLATE/],
    [
      'sip domain of the tenant',
      {},
      { sipDomain: 'demo-two.dcontact.local' },
      /SIP_DOMAIN_MISMATCH/,
    ],
    ['sip domain of telephony', { sipDomain: 'other.local' }, {}, /SIP_DOMAIN_MISMATCH/],
    ['suspended tenant', {}, { lifecycle: 'SUSPENDED' }, /TENANT_REQUIRED/],
    ['killed gate', {}, { killed: true }, /SANDBOX_SCOPE_REQUIRED/],
    ['pilot gate', {}, { state: 'CAPPED_PILOT' }, /SANDBOX_SCOPE_REQUIRED/],
  ];
  for (const [name, overrides, initial, pattern] of cases) {
    const f = fixture({ state: 'SANDBOX', on: true, ...initial });
    await assert.rejects(f.run(['on', 'operator:solo'], overrides), pattern, name);
    assert.deepEqual(f.calls, [['switch', false]], name);
    assert.equal(f.gate()?.technicalSwitchOn, false, name);
  }
  // a matching tenant domain written explicitly is accepted
  const ok = fixture({ state: 'SANDBOX', sipDomain: 'solo.test' });
  assert.equal(
    (await ok.run(['on', 'operator:solo'], { sipDomain: 'solo.test' })).status,
    'SANDBOX_ENABLED',
  );
});

test('a failure while preparing leaves the switch off', async () => {
  const failing = fixture({ state: 'SANDBOX', on: true, failAllow: true });
  await assert.rejects(failing.run(['on', 'operator:solo']), /allow failed/);
  assert.equal(failing.gate()?.technicalSwitchOn, false);
  assert.equal(failing.calls.filter((call) => call[0] === 'switch' && call[1] === true).length, 0);
});

test('a concurrent off during on wins: the final switch-on does not happen', async () => {
  let f: ReturnType<typeof fixture>;
  f = fixture({
    state: 'SANDBOX',
    on: true,
    duringAllow: async () => {
      await f.control.setTechnicalSwitch({}, false);
    },
  });
  await assert.rejects(f.run(['on', 'operator:solo']), /SOLO_SWITCH_CHANGED_DURING_ON/);
  assert.equal(f.gate()?.technicalSwitchOn, false);
});

test('an off that lands right after on first closed the gate still wins', async () => {
  let f: ReturnType<typeof fixture>;
  f = fixture({
    state: 'SANDBOX',
    on: true,
    afterFirstClose: async () => {
      await f.control.setTechnicalSwitch({}, false);
    },
  });
  await assert.rejects(f.run(['on', 'operator:solo']), /SOLO_SWITCH_CHANGED_DURING_ON/);
  assert.equal(f.gate()?.technicalSwitchOn, false);
  assert.equal(f.calls.filter((call) => call[0] === 'allow').length, 0);
});

test('on revokes allowlist entries of numbers and agents that are no longer eligible', async () => {
  const until = new Date('2026-12-30T00:00:00.000Z');
  const entry = (id: string, agentUserId: string, targetIdentityId: string): Entry => ({
    id,
    agentUserId,
    targetIdentityId,
    revokedAt: null,
    validUntil: until,
  });
  const { calls, run, entries } = fixture({
    state: 'SANDBOX',
    entries: [
      entry('keep', 'agent-a', 'identity-1990'),
      entry('old-number', 'agent-a', 'identity-1999'),
      entry('old-agent', 'agent-gone', 'identity-1990'),
    ],
  });
  const result = (await run(['on', 'operator:solo'])) as { revoked: number };
  assert.equal(result.revoked, 2);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'revoke').map((call) => call[1]),
    ['old-number', 'old-agent'],
  );
  assert.equal(entries.find((e) => e.id === 'keep')?.revokedAt, null);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'audit' && call[1] === 'VOICE_ALLOWLIST_REVOKED'),
    [
      ['audit', 'VOICE_ALLOWLIST_REVOKED', 'operator:solo', 'old-number'],
      ['audit', 'VOICE_ALLOWLIST_REVOKED', 'operator:solo', 'old-agent'],
    ],
  );
});

test('only sandbox numbers are accepted from SIP_TEST_CUSTOMERS', () => {
  assert.deepEqual(parseSoloTestNumbers('1990:answer, 1991:noanswer,1990:busy'), ['1990', '1991']);
  assert.throws(() => parseSoloTestNumbers(undefined), /TEST_CUSTOMERS_REQUIRED/);
  assert.throws(() => parseSoloTestNumbers('19900:answer'), /TEST_CUSTOMERS_REQUIRED/);
});
