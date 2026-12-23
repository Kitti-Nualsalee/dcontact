import assert from 'node:assert/strict';
import test from 'node:test';
import { ManagedVoiceReconciliationRequiredError } from './managed-voice-adapter.js';
import type { ManagedVoiceDirectCommand } from '@d-contact/router';
import {
  FreeSwitchManagedVoiceAdapter,
  type ManagedVoiceEslTransport,
  ORIGINATE_OVER_MS,
  readManagedVoiceExternalDialTemplate,
} from './managed-voice-adapter.js';

const command: ManagedVoiceDirectCommand = {
  commandId: 'a0000000-0000-4000-8000-000000000001',
  tenantId: 'a0000000-0000-4000-8000-000000000002',
  interactionId: 'a0000000-0000-4000-8000-000000000003',
  callUuid: 'a0000000-0000-4000-8000-000000000004',
  offerId: 'a0000000-0000-4000-8000-000000000005',
  blegUuid: 'a0000000-0000-4000-8000-000000000006',
  agentId: 'a0000000-0000-4000-8000-000000000007',
  telephonyNodeId: 'fs-test',
  agentExtension: '1101',
  type: 'offer.create',
  expiresAt: new Date(Date.now() + 20000).toISOString(),
};

class Switch implements ManagedVoiceEslTransport {
  channels = new Map<string, Record<string, string>>();
  commands: string[] = [];
  retainOnKill = false;
  globals = new Map<string, string>();
  deferOriginate = false;
  loseReply = false;
  constructor() {
    this.channels.set(command.callUuid, {
      dcontact_tenant_id: command.tenantId,
      dcontact_node_id: command.telephonyNodeId,
      dcontact_call_uuid: command.callUuid,
    });
  }
  async request(value: string) {
    this.commands.push(value);
    const [, action, channel, name] = value.split(' ');
    if (action === 'global_getvar') return this.globals.get(channel) ?? '-ERR no reply';
    if (action === 'global_setvar') {
      const separator = channel.indexOf('=');
      this.globals.set(channel.slice(0, separator), channel.slice(separator + 1));
      return '+OK';
    }
    if (action === 'uuid_exists') return String(this.channels.has(channel));
    if (action === 'uuid_getvar') return this.channels.get(channel)?.[name] ?? '_undef_';
    if (action === 'uuid_setvar') {
      this.channels.get(channel)![name] = value.split(' ')[4];
      return '+OK';
    }
    if (action === 'originate') {
      const variables = Object.fromEntries(
        [...value.matchAll(/([a-z_]+)=([^,}]+)/g)].map((match) => [match[1], match[2]]),
      );
      variables.answered_time = '0';
      if (!this.deferOriginate) this.channels.set(variables.origination_uuid, variables);
      if (this.loseReply) throw new Error('response lost');
      return '+OK Job-UUID: a0000000-0000-4000-8000-000000000008';
    }
    if (action === 'uuid_kill') {
      if (!this.retainOnKill) this.channels.delete(channel);
      return '+OK';
    }
    if (action === 'uuid_answer') {
      this.channels.get(channel)!.answer_state = 'answered';
      return '+OK';
    }
    if (action === 'uuid_bridge') {
      this.channels.get(channel)!.bridge_uuid = name;
      return '+OK';
    }
    throw new Error(`Unexpected command ${value}`);
  }
}

test('an offer replay uses the stable B-leg and exact variables without originating again', async () => {
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  assert.deepEqual(await adapter.execute(command), { confirmed: true });
  assert.deepEqual(await adapter.execute(command), { confirmed: true });
  assert.equal(transport.commands.filter((value) => value.startsWith('bgapi originate')).length, 1);
  assert.equal(transport.channels.get(command.blegUuid)?.dcontact_offer_id, command.offerId);
  assert.equal(transport.channels.get(command.blegUuid)?.dcontact_agent_id, command.agentId);
  assert.deepEqual(await adapter.execute({ ...command, type: 'call.bridge' }), { confirmed: true });
  assert.deepEqual(await adapter.execute({ ...command, type: 'call.bridge' }), { confirmed: true });
  assert.equal(transport.commands.filter((value) => value.startsWith('api uuid_bridge')).length, 1);
  // The customer is answered before every bridge (the dev dialplan parks without answering)
  const answer = transport.commands.indexOf(`api uuid_answer ${command.callUuid}`);
  assert.ok(answer >= 0);
  assert.ok(answer < transport.commands.findIndex((value) => value.startsWith('api uuid_bridge')));
  assert.equal(transport.channels.get(command.callUuid)?.answer_state, 'answered');
});

const offerDialString = async (caller?: string) => {
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute({ ...command, ...(caller === undefined ? {} : { caller }) });
  return transport.commands.find((value) => value.startsWith('bgapi originate'))!;
};

test('an offer shows the number that called in, without a name D-Phone reads as another kind of call', async () => {
  for (const caller of ['0810000004', '+66810000004', '1002']) {
    const originate = await offerDialString(caller);
    assert.ok(originate.includes(`,origination_caller_id_number=${caller},`));
    assert.doesNotMatch(originate, /origination_caller_id_name|ignore_display_updates/);
  }
});

test('an offer without a usable caller number shows a withheld number', async () => {
  for (const caller of [
    undefined, // an older Router does not send it
    '',
    'anonymous',
    '08-1000',
    '0810000004,park_after_bridge=false',
    '0810000004}user/1102',
    '0810000004\n',
  ]) {
    const originate = await offerDialString(caller);
    assert.match(originate, /,origination_caller_id_number=anonymous,ignore_display_updates=true,/);
    if (caller && caller !== 'anonymous') assert.equal(originate.includes(caller), false);
  }
});

test('an offer rung by one version is confirmed, not refused, when another replays it', async () => {
  for (const [first, replay] of [
    [command, { ...command, caller: '0810000004' }],
    [{ ...command, caller: '0810000004' }, command],
  ]) {
    const transport = new Switch();
    await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(first!);
    const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
    assert.deepEqual(await restarted.execute(replay!), { confirmed: true });
    assert.equal(
      transport.commands.filter((value) => value.startsWith('bgapi originate')).length,
      1,
    );
  }
});

test('cancel verifies the real teardown and does not kill the caller; an adapter restart reconciles from the switch', async () => {
  const transport = new Switch();
  await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(command);
  const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  transport.retainOnKill = true;
  assert.deepEqual(await restarted.execute({ ...command, type: 'offer.cancel' }), {
    confirmed: false,
  });
  transport.retainOnKill = false;
  assert.deepEqual(await restarted.execute({ ...command, type: 'offer.cancel' }), {
    confirmed: true,
  });
  assert.equal(transport.channels.has(command.callUuid), true);
  assert.deepEqual(await restarted.execute({ ...command, type: 'call.hangup' }), {
    confirmed: true,
  });
  assert.equal(transport.channels.size, 0);
});

test('scope mismatch and injection are rejected before a destructive dispatch', async () => {
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await assert.rejects(
    adapter.execute({ ...command, telephonyNodeId: 'other' }),
    /INVALID_COMMAND/,
  );
  await assert.rejects(
    adapter.execute({ ...command, agentExtension: '1101 &shutdown()' }),
    /INVALID_OFFER/,
  );
  transport.channels.get(command.callUuid)!.dcontact_tenant_id = 'another-tenant';
  await assert.rejects(adapter.execute({ ...command, type: 'call.hangup' }), /SCOPE_MISMATCH/);
  assert.equal(
    transport.commands.some((value) => value.includes('uuid_kill')),
    false,
  );
});

test('an ambiguous originate is not resent after restart; absence is not quiescence until the real job finishes', async () => {
  const transport = new Switch();
  transport.deferOriginate = true;
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  assert.deepEqual(await adapter.execute(command), { confirmed: false });
  const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  assert.deepEqual(await restarted.execute(command), { confirmed: false });
  await assert.rejects(
    restarted.execute({ ...command, type: 'offer.cancel' }),
    ManagedVoiceReconciliationRequiredError,
  );
  await restarted.backgroundJob('a0000000-0000-4000-8000-000000000008');
  assert.deepEqual(await restarted.execute({ ...command, type: 'offer.cancel' }), {
    confirmed: true,
  });
  assert.equal(transport.commands.filter((value) => value.startsWith('bgapi originate')).length, 1);
});

test('a lost response and a concurrent replay reconcile the same B-leg, and a payload mismatch is not accepted', async () => {
  const transport = new Switch();
  transport.loseReply = true;
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await assert.rejects(adapter.execute(command), /response lost/);
  const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  const results = await Promise.all([restarted.execute(command), restarted.execute(command)]);
  assert.deepEqual(results, [{ confirmed: true }, { confirmed: true }]);
  assert.equal(transport.commands.filter((value) => value.startsWith('bgapi originate')).length, 1);
  await assert.rejects(
    restarted.execute({ ...command, agentExtension: '1102' }),
    /PAYLOAD_MISMATCH/,
  );
});

test('a late B-leg after a cancel absence is torn down before cleanup is confirmed', async () => {
  const transport = new Switch();
  transport.deferOriginate = true;
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute(command);
  await assert.rejects(
    adapter.execute({ ...command, type: 'offer.cancel' }),
    ManagedVoiceReconciliationRequiredError,
  );
  const originate = transport.commands.find((value) => value.startsWith('bgapi originate'))!;
  transport.deferOriginate = false;
  await transport.request(originate);
  assert.deepEqual(await adapter.execute({ ...command, type: 'offer.cancel' }), {
    confirmed: true,
  });
  assert.equal(transport.channels.has(command.callUuid), true);
  assert.equal(transport.channels.has(command.blegUuid), false);
});

test('readiness accepts an actual FreeSWITCH UP and rejects an error response', async () => {
  assert.equal(
    await new FreeSwitchManagedVoiceAdapter(
      { request: async () => 'UP 0 years, 0 days\n1 session(s) since startup' },
      'fs-test',
      'test.local',
    ).ready(),
    true,
  );
  assert.equal(
    await new FreeSwitchManagedVoiceAdapter(
      { request: async () => '-ERR unavailable' },
      'fs-test',
      'test.local',
    ).ready(),
    false,
  );
});

test('a BACKGROUND_JOB that arrives before the Job-UUID mapping can still be used to reconcile absence', async () => {
  const transport = new Switch();
  transport.deferOriginate = true;
  const esl: ManagedVoiceEslTransport = {
    request: async (value) => {
      const response = await transport.request(value);
      if (value.startsWith('bgapi originate'))
        await adapter.backgroundJob(
          'a0000000-0000-4000-8000-000000000008',
          '-ERR USER_NOT_REGISTERED\n',
        );
      return response;
    },
  };
  const adapter = new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local');
  assert.deepEqual(await adapter.execute(command), { confirmed: false });
  assert.deepEqual(
    adapter.takeUnreached().map(({ offerId, unreached }) => ({ offerId, unreached })),
    [{ offerId: command.offerId, unreached: 'USER_NOT_REGISTERED' }],
  );
  assert.deepEqual(await adapter.execute({ ...command, type: 'offer.cancel' }), {
    confirmed: true,
  });
});

test('a phone FreeSWITCH could not reach is told once, with its offer; a phone that rang is not', async () => {
  const job = 'a0000000-0000-4000-8000-000000000008';
  for (const [type, result, unreached] of [
    ['offer.create', '-ERR USER_NOT_REGISTERED\n', 'USER_NOT_REGISTERED'],
    ['offer.create', '-ERR NORMAL_TEMPORARY_FAILURE\n', 'NORMAL_TEMPORARY_FAILURE'],
    ['callback.originate', '-ERR SUBSCRIBER_ABSENT\n', 'SUBSCRIBER_ABSENT'],
    ['offer.create', '-ERR CALL_REJECTED\n', undefined],
    ['offer.create', '-ERR USER_BUSY\n', undefined],
    ['offer.create', '-ERR NO_ANSWER\n', undefined],
    ['offer.create', '+OK 10000000-0000-4000-8000-000000000001\n', undefined],
  ] as const) {
    const transport = new Switch();
    transport.deferOriginate = true;
    const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
    if (type === 'callback.originate') transport.channels.clear();
    await adapter.execute({ ...command, type, destination: '1102' });
    assert.deepEqual(adapter.takeUnreached(), []);
    await adapter.backgroundJob(job, result);
    const told = unreached
      ? [
          {
            tenantId: command.tenantId,
            telephonyNodeId: command.telephonyNodeId,
            callUuid: command.callUuid,
            type: 'call.hangup',
            offerId: command.offerId,
            agentId: command.agentId,
            blegUuid: command.blegUuid,
            unreached,
          },
        ]
      : [];
    assert.deepEqual(adapter.takeUnreached(), told, `${type} ${result}`);
    await adapter.backgroundJob(job, result);
    assert.deepEqual(adapter.takeUnreached(), []);
  }
});

/** the offer command as its cancel, with the time of the offer this long ago */
const cancelled = (agoMs: number, type: ManagedVoiceDirectCommand['type'] = 'offer.cancel') => ({
  ...command,
  type,
  expiresAt: new Date(Date.now() - agoMs).toISOString(),
});

test('a lost originate result keeps a cancel open only until FreeSWITCH must have given up', async () => {
  for (const type of ['offer.cancel', 'call.hangup'] as const) {
    const transport = new Switch();
    await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(command);
    transport.channels.delete(command.blegUuid);
    const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
    // the time of the offer alone proves nothing: the leg can still be on its way
    await assert.rejects(
      restarted.execute(cancelled(ORIGINATE_OVER_MS - 2000, type)),
      ManagedVoiceReconciliationRequiredError,
    );
    assert.deepEqual(await restarted.execute(cancelled(ORIGINATE_OVER_MS, type)), {
      confirmed: true,
    });
    assert.equal(transport.globals.get(`dcontact_offer_${command.blegUuid}`), 'SETTLED');
    assert.equal(transport.channels.has(command.callUuid), type === 'offer.cancel');
  }
});

test('a leg that comes up while its lost originate is given up is killed before the cancel is confirmed', async () => {
  const transport = new Switch();
  await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(command);
  const leg = transport.channels.get(command.blegUuid)!;
  transport.channels.delete(command.blegUuid);
  const restarted = new FreeSwitchManagedVoiceAdapter(
    {
      request: async (value) => {
        if (value.startsWith('api global_getvar')) transport.channels.set(command.blegUuid, leg);
        return transport.request(value);
      },
    },
    'fs-test',
    'test.local',
  );
  assert.deepEqual(await restarted.execute(cancelled(ORIGINATE_OVER_MS)), { confirmed: false });
  assert.notEqual(transport.globals.get(`dcontact_offer_${command.blegUuid}`), 'SETTLED');
  assert.deepEqual(await restarted.execute(cancelled(ORIGINATE_OVER_MS)), { confirmed: true });
  assert.equal(transport.channels.has(command.blegUuid), false);
});

test('a readback tells that the phone of an offer was answered, and never takes an unreadable answer for ringing', async () => {
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute(command);
  const there = { callerExists: true, blegExists: true };
  assert.deepEqual(await adapter.readback(command), there);
  const leg = transport.channels.get(command.blegUuid)!;
  leg.answered_time = '1797479111083914';
  for (const type of ['offer.create', 'callback.originate'] as const)
    assert.deepEqual(await adapter.readback({ ...command, type }), {
      ...there,
      blegAnswered: true,
    });
  assert.deepEqual(await adapter.readback({ ...command, type: 'call.bridge' }), there);
  leg.answered_time = '-ERR no reply';
  await assert.rejects(adapter.readback(command), /PROBE_UNCONFIRMED/);
});

test('restart after a completion was lost while the listener was down: before that it stays UNKNOWN/ACTION_REQUIRED', async () => {
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute(command);
  transport.channels.delete(command.blegUuid);
  const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await assert.rejects(
    restarted.execute(cancelled(0)),
    (error: unknown) =>
      error instanceof ManagedVoiceReconciliationRequiredError &&
      error.code === 'MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN' &&
      error.actionRequired,
  );
  assert.deepEqual(await restarted.execute(command), { confirmed: false });
  assert.equal(transport.commands.filter((value) => value.startsWith('bgapi originate')).length, 1);
  assert.equal(transport.channels.has(command.callUuid), true);
});

test('an ACTIVE readback after a listener restart checks real absence without teardown even when the offer deadline has passed', async () => {
  const transport = new Switch();
  await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(command);
  const restarted = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  const active = {
    ...command,
    type: 'call.bridge' as const,
    expiresAt: '2000-01-01T00:00:00.000Z',
  };
  transport.commands.length = 0;
  assert.deepEqual(await restarted.readback(active), { callerExists: true, blegExists: true });
  transport.channels.delete(command.callUuid);
  assert.deepEqual(await restarted.readback(active), { callerExists: false, blegExists: true });
  transport.channels.delete(command.blegUuid);
  assert.deepEqual(await restarted.readback(active), { callerExists: false, blegExists: false });
  assert.equal(
    transport.commands.every((value) => /^api uuid_(exists|getvar) /.test(value)),
    true,
  );
});

/**
 * A switch that destroys a channel in the middle of the scope read, like a hangup racing the probe: `vanish` maps a
 * channel to the number of uuid_getvar replies it still answers before it disappears. `stale` channels answer
 * uuid_getvar with an error while uuid_exists still reports them, which must stay a mismatch
 */
class VanishingSwitch extends Switch {
  vanish = new Map<string, number>();
  stale = new Set<string>();
  override async request(value: string) {
    const [, action, channel] = value.split(' ');
    if (action === 'uuid_getvar' && this.stale.has(channel)) {
      this.commands.push(value);
      return '-ERR No such channel!';
    }
    const remaining = this.vanish.get(channel);
    if (action === 'uuid_getvar' && remaining !== undefined) {
      if (remaining > 0) this.vanish.set(channel, remaining - 1);
      else {
        this.vanish.delete(channel);
        this.commands.push(value);
        this.channels.delete(channel);
        return '-ERR No such channel!';
      }
    }
    return super.request(value);
  }
}

const settledMarker = `dcontact_offer_${command.blegUuid}`;

test('a readback reports a leg destroyed between the existence probe and the scope read as absent', async () => {
  const transport = new VanishingSwitch();
  await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(command);
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  const active = { ...command, type: 'call.bridge' as const };
  transport.vanish.set(command.blegUuid, 0);
  assert.deepEqual(await adapter.readback(active), { callerExists: true, blegExists: false });
  // The caller disappears after two of its scope variables already matched
  transport.vanish.set(command.callUuid, 2);
  assert.deepEqual(await adapter.readback(active), { callerExists: false, blegExists: false });
});

test('a readback still rejects a scope read that fails while the channel exists', async () => {
  const transport = new VanishingSwitch();
  await new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local').execute(command);
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  transport.stale.add(command.blegUuid);
  await assert.rejects(
    adapter.readback({ ...command, type: 'call.bridge' }),
    /MANAGED_VOICE_CHANNEL_SCOPE_MISMATCH/,
  );
  assert.equal(
    transport.commands.some((value) => value.includes('uuid_kill')),
    false,
  );
});

test('a call.hangup whose Agent leg is destroyed during the readback confirms once the offer is settled', async () => {
  const transport = new VanishingSwitch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute(command);
  transport.globals.set(settledMarker, 'SETTLED');
  transport.vanish.set(command.blegUuid, 0);
  assert.deepEqual(await adapter.execute({ ...command, type: 'call.hangup' }), {
    confirmed: true,
  });
  assert.equal(transport.channels.has(command.callUuid), false);
  assert.equal(transport.globals.get(settledMarker), 'SETTLED');
});

test('a call.hangup whose Agent leg is destroyed before the offer settles asks for reconciliation, not a scope error', async () => {
  const transport = new VanishingSwitch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute(command);
  transport.vanish.set(command.blegUuid, 0);
  await assert.rejects(
    adapter.execute({ ...command, type: 'call.hangup' }),
    ManagedVoiceReconciliationRequiredError,
  );
});

test('an offer replay whose Agent leg is destroyed mid-read is unconfirmed and never originates again', async () => {
  for (const answered of [0, 6]) {
    // 0: gone at the first scope variable; 6: gone after the scope matched, at the fingerprint read
    const transport = new VanishingSwitch();
    const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
    await adapter.execute(command);
    transport.vanish.set(command.blegUuid, answered);
    assert.deepEqual(await adapter.execute(command), { confirmed: false });
    assert.deepEqual(await adapter.execute(command), { confirmed: false });
    assert.equal(
      transport.commands.filter((value) => value.startsWith('bgapi originate')).length,
      1,
    );
  }
});

test('bindCaller leaves a caller that hangs up mid-bind instead of reporting a scope mismatch', async () => {
  const resolver = async () => 'alpha.tenants.test';
  const multi = new VanishingSwitch();
  multi.channels.set(command.callUuid, { domain_name: 'alpha.tenants.test' });
  multi.vanish.set(command.callUuid, 0);
  await new FreeSwitchManagedVoiceAdapter(multi, 'fs-test', resolver).bindCaller(
    command.tenantId,
    command.callUuid,
  );
  const legacy = new VanishingSwitch();
  legacy.vanish.set(command.callUuid, 0);
  await new FreeSwitchManagedVoiceAdapter(legacy, 'fs-test', 'test.local').bindCaller(
    command.tenantId,
    command.callUuid,
  );
  for (const transport of [multi, legacy])
    assert.equal(
      transport.commands.some((value) => value.includes('uuid_setvar')),
      false,
    );
});

test('an ACTIVE readback rejects an unknown probe and a foreign scope instead of reporting absence', async () => {
  const unavailable = new FreeSwitchManagedVoiceAdapter(
    { request: async () => '-ERR unavailable' },
    'fs-test',
    'test.local',
  );
  await assert.rejects(unavailable.readback(command), /PROBE_UNCONFIRMED/);
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await assert.rejects(
    adapter.readback({ ...command, telephonyNodeId: 'wrong-node' }),
    /INVALID_COMMAND/,
  );
  transport.channels.get(command.callUuid)!.dcontact_tenant_id = 'foreign';
  await assert.rejects(adapter.readback(command), /SCOPE_MISMATCH/);
  assert.equal(
    transport.commands.some((value) => value.includes('uuid_kill')),
    false,
  );
});

test('#979 multi-tenant: originate uses the SIP domain of the tenant in the command, not a single process-wide value', async () => {
  const otherTenant = 'a0000000-0000-4000-8000-0000000000aa';
  const domains: Record<string, string> = {
    [command.tenantId]: 'alpha.tenants.test',
    [otherTenant]: 'beta.tenants.test',
  };
  const lookups: string[] = [];
  const resolver = async (tenantId: string) => {
    lookups.push(tenantId);
    return domains[tenantId];
  };
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', resolver);
  assert.deepEqual(await adapter.execute(command), { confirmed: true });
  const originate = transport.commands.find((value) => value.startsWith('bgapi originate'))!;
  assert.match(originate, /domain_name=alpha\.tenants\.test[,}]/);
  assert.match(originate, /user\/1101@alpha\.tenants\.test &park\(\)$/);
  assert.doesNotMatch(originate, /beta\.tenants\.test/);
  assert.deepEqual(lookups, [command.tenantId]);

  const beta = {
    ...command,
    tenantId: otherTenant,
    commandId: 'a0000000-0000-4000-8000-0000000000b1',
    callUuid: 'a0000000-0000-4000-8000-0000000000b4',
    blegUuid: 'a0000000-0000-4000-8000-0000000000b6',
  };
  transport.channels.set(beta.callUuid, {
    dcontact_tenant_id: otherTenant,
    dcontact_node_id: 'fs-test',
    dcontact_call_uuid: beta.callUuid,
  });
  assert.deepEqual(await adapter.execute(beta), { confirmed: true });
  const second = transport.commands.filter((value) => value.startsWith('bgapi originate'))[1];
  assert.match(second, /user\/1101@beta\.tenants\.test &park\(\)$/);
});

test('#979 a tenant without a SIP domain (not ACTIVE) is rejected before setting a marker or originating', async () => {
  const transport = new Switch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', async () => undefined);
  await assert.rejects(adapter.execute(command), /MANAGED_VOICE_TENANT_SIP_DOMAIN_UNAVAILABLE/);
  assert.equal(
    transport.commands.some(
      (value) => value.startsWith('api global_setvar') || value.startsWith('bgapi originate'),
    ),
    false,
  );
  const injected = new FreeSwitchManagedVoiceAdapter(
    transport,
    'fs-test',
    async () => 'evil.test} &bridge(x)',
  );
  await assert.rejects(injected.execute(command), /MANAGED_VOICE_TENANT_SIP_DOMAIN_UNAVAILABLE/);
});

test('#979 multi-tenant bindCaller binds only channels whose domain_name matches the SIP domain of the tenant', async () => {
  const resolver = async (tenantId: string) =>
    tenantId === command.tenantId ? 'alpha.tenants.test' : undefined;
  const transport = new Switch();
  transport.channels.set(command.callUuid, { domain_name: 'beta.tenants.test' });
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', resolver);
  await assert.rejects(
    adapter.bindCaller(command.tenantId, command.callUuid),
    /MANAGED_VOICE_CHANNEL_SCOPE_MISMATCH/,
  );
  assert.equal(transport.channels.get(command.callUuid)?.dcontact_tenant_id, undefined);

  transport.channels.set(command.callUuid, { domain_name: 'alpha.tenants.test' });
  await adapter.bindCaller(command.tenantId, command.callUuid);
  assert.equal(transport.channels.get(command.callUuid)?.dcontact_tenant_id, command.tenantId);
  assert.equal(transport.channels.get(command.callUuid)?.dcontact_node_id, 'fs-test');

  // The old single-value mode (e1-sandbox) does not check domain_name, to keep the original behavior
  const legacy = new Switch();
  legacy.channels.set(command.callUuid, { domain_name: 'other.test' });
  await new FreeSwitchManagedVoiceAdapter(legacy, 'fs-test', 'test.local').bindCaller(
    command.tenantId,
    command.callUuid,
  );
  assert.equal(legacy.channels.get(command.callUuid)?.dcontact_tenant_id, command.tenantId);
});

test('#979 a tenant suspended during a call: cleanup commands can still bind and hang up, but a new originate is not allowed', async () => {
  const resolver = async (_tenantId: string, purpose: 'originate' | 'bind') =>
    purpose === 'bind' ? 'alpha.tenants.test' : undefined;
  const transport = new Switch();
  transport.channels.set(command.callUuid, { domain_name: 'alpha.tenants.test' });
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', resolver);
  await adapter.bindCaller(command.tenantId, command.callUuid);
  await assert.rejects(adapter.execute(command), /MANAGED_VOICE_TENANT_SIP_DOMAIN_UNAVAILABLE/);
  assert.equal(
    transport.commands.some((value) => value.startsWith('bgapi originate')),
    false,
  );
  const hangup = { ...command, type: 'call.hangup' as const };
  await adapter.bindCaller(hangup.tenantId, hangup.callUuid);
  assert.deepEqual(await adapter.execute(hangup), { confirmed: true });
  assert.equal(transport.channels.has(command.callUuid), false);
});

test('#1061 a callback rings the Agent first and bridges the customer internal number on answer, once', async () => {
  const callback: ManagedVoiceDirectCommand = {
    ...command,
    type: 'callback.originate',
    destination: '1201',
    expiresAt: new Date(Date.now() + 20000).toISOString(),
  };
  const channels = new Map<string, Record<string, string>>();
  const globals = new Map<string, string>();
  const sent: string[] = [];
  const esl: ManagedVoiceEslTransport = {
    async request(value) {
      sent.push(value);
      const [, action, channel, name] = value.split(' ');
      if (action === 'global_getvar') return globals.get(channel) ?? '-ERR no reply';
      if (action === 'global_setvar') {
        const separator = channel.indexOf('=');
        globals.set(channel.slice(0, separator), channel.slice(separator + 1));
        return '+OK';
      }
      if (action === 'uuid_exists') return String(channels.has(channel));
      if (action === 'uuid_getvar') return channels.get(channel)?.[name] ?? '_undef_';
      if (action === 'originate') {
        // only the Agent leg exists until the Agent answers
        const agentLeg = /\{([^}]*)\}/.exec(value)![1]!;
        channels.set(
          callback.blegUuid,
          Object.fromEntries(
            // FreeSWITCH splits the variable list on unescaped commas only
            agentLeg.split(/(?<!\\),/).map((pair) => {
              const separator = pair.indexOf('=');
              return [pair.slice(0, separator), pair.slice(separator + 1)];
            }),
          ),
        );
        return '+OK Job-UUID: a0000000-0000-4000-8000-000000000008';
      }
      return '+OK';
    },
  };
  const adapter = new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local');
  assert.deepEqual(await adapter.execute(callback), { confirmed: true });
  const originate = sent.filter((value) => value.startsWith('bgapi originate'));
  assert.equal(originate.length, 1);
  assert.match(
    originate[0]!,
    new RegExp(
      `^bgapi originate \\{origination_uuid=${callback.blegUuid},origination_caller_id_number=1201,.*\\}user/1101@test\\.local ` +
        `&bridge\\(\\[origination_uuid=${callback.callUuid},.*dcontact_call_uuid=${callback.callUuid},.*\\]user/1201@test\\.local\\)$`,
    ),
  );
  assert.ok(originate[0]!.includes(`dcontact_offer_id=${callback.offerId}`));
  assert.ok(!originate[0]!.includes('ignore_display_updates'));
  // the Agent hears ringback, not silence, while the customer rings; the tone's commas do not split the variable list
  const agentLeg = channels.get(callback.blegUuid)!;
  assert.equal(agentLeg.ringback, '%(2000\\,4000\\,440\\,480)');
  assert.equal(agentLeg.instant_ringback, 'true');
  assert.equal(agentLeg.hangup_after_bridge, 'true');
  assert.doesNotMatch(/\[([^\]]*)\]/.exec(originate[0]!)![1]!, /ringback/);
  // a replay finds the Agent leg and does not ring again
  assert.deepEqual(await adapter.execute({ ...callback }), { confirmed: true });
  assert.equal(sent.filter((value) => value.startsWith('bgapi originate')).length, 1);
  // only internal numbers, and no injection through the number
  for (const destination of ['2001', '1201 &park', undefined])
    await assert.rejects(
      adapter.execute({
        ...callback,
        commandId: 'a0000000-0000-4000-8000-000000000009',
        destination,
      }),
      /MANAGED_VOICE_INVALID_OFFER/,
    );
});

function callbackSwitch(blegUuid: string) {
  const channels = new Map<string, Record<string, string>>();
  const globals = new Map<string, string>();
  const sent: string[] = [];
  const esl: ManagedVoiceEslTransport = {
    async request(value) {
      sent.push(value);
      const [, action, channel, name] = value.split(' ');
      if (action === 'global_getvar') return globals.get(channel) ?? '-ERR no reply';
      if (action === 'global_setvar') {
        const separator = channel.indexOf('=');
        globals.set(channel.slice(0, separator), channel.slice(separator + 1));
        return '+OK';
      }
      if (action === 'uuid_exists') return String(channels.has(channel));
      if (action === 'uuid_getvar') return channels.get(channel)?.[name] ?? '_undef_';
      if (action === 'originate') {
        const agentLeg = /\{([^}]*)\}/.exec(value)![1]!;
        channels.set(
          blegUuid,
          Object.fromEntries(
            agentLeg.split(/(?<!\\),/).map((pair) => {
              const separator = pair.indexOf('=');
              return [pair.slice(0, separator), pair.slice(separator + 1)];
            }),
          ),
        );
        return '+OK Job-UUID: a0000000-0000-4000-8000-000000000008';
      }
      return '+OK';
    },
  };
  return { esl, sent, globals };
}

const tenantSettings = { callerId: '021000004', allowedCountryCodes: ['66'] };
const externalRoute = {
  dialTemplate: 'sofia/pstn-sim/{number}@192.168.31.206:5060',
  settings: async (tenantId: string) =>
    tenantId === command.tenantId ? tenantSettings : undefined,
};

test('#1126 an outside number leaves through Kamailio with the tenant domain and its caller ID', async () => {
  const callback: ManagedVoiceDirectCommand = {
    ...command,
    type: 'callback.originate',
    destination: '0812345678',
    expiresAt: new Date(Date.now() + 20000).toISOString(),
  };
  const { esl, sent } = callbackSwitch(callback.blegUuid);
  const adapter = new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local', externalRoute);
  assert.deepEqual(await adapter.execute(callback), { confirmed: true });
  const originate = sent.filter((value) => value.startsWith('bgapi originate'));
  assert.equal(originate.length, 1);
  // the Agent still rings on the directory and sees the customer's number
  assert.match(
    originate[0]!,
    /^bgapi originate \{[^}]*origination_caller_id_number=0812345678,[^}]*\}user\/1101@test\.local /,
  );
  const customerLeg = /&bridge\(\[([^\]]*)\](.*)\)$/.exec(originate[0]!)!;
  assert.equal(customerLeg[2], 'sofia/pstn-sim/0812345678@192.168.31.206:5060');
  assert.ok(customerLeg[1]!.includes('origination_caller_id_number=021000004'));
  assert.ok(customerLeg[1]!.includes('sip_h_X-DContact-Domain=test.local'));
  // a G.711 trunk refuses the Opus the Agent's browser negotiated; only the customer leg is limited
  assert.ok(customerLeg[1]!.split(',').includes('absolute_codec_string=^^:PCMU:PCMA'));
  assert.equal(originate[0]!.split('absolute_codec_string').length, 2);
  assert.ok(customerLeg[1]!.includes('origination_caller_id_name=021000004'));
  assert.ok(customerLeg[1]!.includes(`origination_uuid=${callback.callUuid}`));

  // E.164 is accepted as well
  const e164 = {
    ...callback,
    commandId: 'a0000000-0000-4000-8000-000000000010',
    blegUuid: 'a0000000-0000-4000-8000-000000000011',
    destination: '+66812345678',
  };
  const other = callbackSwitch(e164.blegUuid);
  await new FreeSwitchManagedVoiceAdapter(
    other.esl,
    'fs-test',
    'test.local',
    externalRoute,
  ).execute(e164);
  assert.match(
    other.sent.find((value) => value.startsWith('bgapi originate'))!,
    /sofia\/pstn-sim\/\+66812345678@/,
  );
});

test('#1126 an internal number keeps the directory route even when an outside route is configured', async () => {
  const callback: ManagedVoiceDirectCommand = {
    ...command,
    type: 'callback.originate',
    destination: '1201',
    expiresAt: new Date(Date.now() + 20000).toISOString(),
  };
  const { esl, sent } = callbackSwitch(callback.blegUuid);
  await new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local', externalRoute).execute(
    callback,
  );
  const originate = sent.find((value) => value.startsWith('bgapi originate'))!;
  assert.match(originate, /\]user\/1201@test\.local\)$/);
  assert.doesNotMatch(originate, /X-DContact-Domain/);
  assert.doesNotMatch(originate, /absolute_codec_string/);
});

test('#1126 an outside number without a route or caller ID is rejected before the Agent rings', async () => {
  const callback: ManagedVoiceDirectCommand = {
    ...command,
    type: 'callback.originate',
    destination: '0812345678',
    expiresAt: new Date(Date.now() + 20000).toISOString(),
  };
  for (const route of [
    undefined,
    { ...externalRoute, settings: async () => undefined },
    // a caller ID that would look like an Agent is never presented
    { ...externalRoute, settings: async () => ({ ...tenantSettings, callerId: '1234' }) },
  ]) {
    const { esl, sent, globals } = callbackSwitch(callback.blegUuid);
    await assert.rejects(
      new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local', route).execute(callback),
      /MANAGED_VOICE_EXTERNAL_ROUTE_UNAVAILABLE/,
    );
    assert.equal(sent.filter((value) => value.startsWith('bgapi originate')).length, 0);
    assert.equal(globals.size, 0);
  }
  // malformed outside numbers and injection are still rejected
  const { esl } = callbackSwitch(callback.blegUuid);
  const adapter = new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local', externalRoute);
  for (const destination of ['0012345678', '0812345678@evil', '+0812345678', '0812345678,x=y'])
    await assert.rejects(
      adapter.execute({ ...callback, destination }),
      /MANAGED_VOICE_INVALID_OFFER/,
    );
});

test('#1129 an outside number outside the tenant countries is refused before the Agent rings', async () => {
  for (const destination of ['+6512345678', '+88212345678']) {
    const callback: ManagedVoiceDirectCommand = {
      ...command,
      type: 'callback.originate',
      destination,
      expiresAt: new Date(Date.now() + 20000).toISOString(),
    };
    const { esl, sent, globals } = callbackSwitch(callback.blegUuid);
    await assert.rejects(
      new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local', externalRoute).execute(
        callback,
      ),
      /MANAGED_VOICE_EXTERNAL_NUMBER_NOT_ALLOWED/,
    );
    assert.equal(sent.filter((value) => value.startsWith('bgapi originate')).length, 0);
    assert.equal(globals.size, 0);
  }
});

test('#1126 the outside dial template is read from env', () => {
  assert.equal(readManagedVoiceExternalDialTemplate({}), undefined);
  assert.equal(
    readManagedVoiceExternalDialTemplate({
      TELEPHONY_EXTERNAL_DIAL_TEMPLATE: 'sofia/pstn-sim/{number}@192.168.31.206:5060',
    }),
    'sofia/pstn-sim/{number}@192.168.31.206:5060',
  );
  for (const value of [
    'sofia/pstn-sim/x@k',
    'sofia/pstn-sim/{number}@k &park',
    '{number},{number}',
  ])
    assert.throws(() =>
      readManagedVoiceExternalDialTemplate({ TELEPHONY_EXTERNAL_DIAL_TEMPLATE: value }),
    );
});

test('a callback to a customer the team may not see puts no number on the Agent leg', async () => {
  const sent: string[] = [];
  let rang = false;
  const esl: ManagedVoiceEslTransport = {
    async request(value) {
      sent.push(value);
      const [, action] = value.split(' ');
      if (action === 'global_getvar') return '-ERR no reply';
      if (action === 'uuid_exists') return String(rang);
      if (action === 'originate') {
        // stop here: only the dial string matters
        rang = true;
        throw new Error('STOP');
      }
      return '+OK';
    },
  };
  const adapter = new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local');
  await assert.rejects(
    adapter.execute({
      ...command,
      type: 'callback.originate',
      destination: '1201',
      hideDestination: true,
      expiresAt: new Date(Date.now() + 20000).toISOString(),
    }),
    /STOP/,
  );
  const originate = sent.find((value) => value.startsWith('bgapi originate'))!;
  const [, agentLeg, bridge] = /\{([^}]*)\}(.*)$/.exec(originate)!;
  assert.match(agentLeg!, /origination_caller_id_number=anonymous/);
  assert.match(agentLeg!, /ignore_display_updates=true/);
  assert.doesNotMatch(agentLeg!, /=1201/);
  assert.match(bridge!, /user\/1201@test\.local/);
});

/**
 * #1267: a customer bridged with an Agent as FreeSWITCH 1.11.3 does it: the customer's leg keeps `bridge_uuid` and
 * `signal_bond` after the legs were taken apart, only the Agent's leg loses `signal_bond`
 */
class TalkingSwitch extends Switch {
  /** answers instead of FreeSWITCH; undefined leaves the command to it */
  override?: (action: string, value: string) => string | undefined;
  constructor() {
    super();
    const scope = { ...this.channels.get(command.callUuid)! };
    Object.assign(this.channels.get(command.callUuid)!, {
      bridge_uuid: command.blegUuid,
      signal_bond: command.blegUuid,
    });
    this.channels.set(command.blegUuid, {
      ...scope,
      dcontact_offer_id: command.offerId!,
      dcontact_agent_id: command.agentId!,
      dcontact_bleg_uuid: command.blegUuid,
      signal_bond: command.callUuid,
    });
    this.globals.set(`dcontact_offer_${command.blegUuid}`, 'SETTLED');
  }
  async request(value: string) {
    const [, action, channel, name] = value.split(' ');
    const answer = this.override?.(action!, value);
    if (answer !== undefined) {
      this.commands.push(value);
      return answer;
    }
    const known = ['uuid_transfer', 'uuid_break', 'uuid_broadcast', 'uuid_record'].includes(
      action!,
    );
    const unset = action === 'uuid_setvar' && value.split(' ').length === 4;
    if (known || unset) this.commands.push(value);
    if (unset) delete this.channels.get(channel!)![name!];
    if (action === 'uuid_transfer') delete this.channels.get(channel!)!.signal_bond;
    if (known || unset) return '+OK';
    const result = await super.request(value);
    if (action === 'uuid_bridge') {
      this.channels.get(channel!)!.signal_bond = name!;
      this.channels.get(name!)!.signal_bond = channel!;
    }
    return result;
  }
}
const holdCommand: ManagedVoiceDirectCommand = {
  ...command,
  type: 'transfer.hold',
  transferId: 'a0000000-0000-4000-8000-00000000000a',
};
const customerOf = (transport: Switch) => transport.channels.get(command.callUuid);

test('a hold keeps the customer, takes the Agent off the call and plays the waiting sound', async () => {
  const transport = new TalkingSwitch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  assert.deepEqual(await adapter.execute(holdCommand), { confirmed: true, customer: 'HELD' });
  const steps = transport.commands.filter((value) =>
    /setvar|transfer|record|broadcast/.test(value),
  );
  assert.deepEqual(steps, [
    `api uuid_setvar ${command.callUuid} park_after_bridge true`,
    `api uuid_setvar ${command.callUuid} uuid_bridge_park_on_cancel true`,
    `api uuid_transfer ${command.blegUuid} park: inline`,
    `api uuid_record ${command.callUuid} stop all`,
    `api uuid_setvar ${command.callUuid} bridge_uuid`,
    `api uuid_broadcast ${command.callUuid} playback::{dcontact_play=waiting}tone_stream://%(2000,4000,440,480);loops=-1 aleg`,
  ]);
  assert.equal(transport.channels.has(command.blegUuid), true, 'the Agent is still connected');
  assert.deepEqual(await adapter.execute(holdCommand), { confirmed: true, customer: 'HELD' });
  // leg.hangup ends the leg of the Agent and nothing else
  assert.deepEqual(await adapter.execute({ ...holdCommand, type: 'leg.hangup' }), {
    confirmed: true,
  });
  assert.deepEqual([...transport.channels.keys()], [command.callUuid]);
  assert.deepEqual(await adapter.execute(holdCommand), { confirmed: true, customer: 'HELD' });
});

test('a hold that FreeSWITCH refuses leaves the customer with the Agent as before', async () => {
  const transport = new TalkingSwitch();
  transport.override = (action) => (action === 'uuid_transfer' ? '-ERR' : undefined);
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  assert.deepEqual(await adapter.execute(holdCommand), { confirmed: true, customer: 'WITH_AGENT' });
  assert.equal(customerOf(transport)?.park_after_bridge, undefined);
  assert.equal(
    transport.commands.some((value) => value.includes('uuid_broadcast')),
    false,
  );
});

test('a hold says the customer is gone only when FreeSWITCH says so, at any step', async () => {
  const gone = new TalkingSwitch();
  gone.channels.delete(command.callUuid);
  const adapterOf = (transport: Switch) =>
    new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  assert.deepEqual(await adapterOf(gone).execute(holdCommand), {
    confirmed: true,
    customer: 'GONE',
  });
  const leaving = new TalkingSwitch();
  leaving.override = (action, value) => {
    if (action !== 'uuid_setvar' || !value.includes('park_after_bridge')) return undefined;
    leaving.channels.delete(command.callUuid);
    return '-ERR No such channel!';
  };
  assert.deepEqual(await adapterOf(leaving).execute(holdCommand), {
    confirmed: true,
    customer: 'GONE',
  });
  const unread = new TalkingSwitch();
  unread.override = (action, value) =>
    action === 'uuid_setvar' && value.includes('park_after_bridge') ? '-ERR' : undefined;
  await assert.rejects(adapterOf(unread).execute(holdCommand), /UNCONFIRMED/);
  await assert.rejects(
    adapterOf(new TalkingSwitch()).execute({ ...holdCommand, transferId: undefined }),
    /INVALID_COMMAND/,
  );
});

test('a bridge ends the hold, and what FreeSWITCH left on the customer does not count as bridged', async () => {
  const transport = new TalkingSwitch();
  // the hold could not remove it
  transport.override = (action, value) =>
    action === 'uuid_setvar' && value.endsWith(' bridge_uuid') ? '+OK' : undefined;
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute(holdCommand);
  assert.equal(customerOf(transport)?.bridge_uuid, command.blegUuid);
  const back: ManagedVoiceDirectCommand = { ...command, type: 'call.bridge' };
  assert.deepEqual(await adapter.execute(back), { confirmed: true });
  assert.equal(transport.commands.filter((value) => value.includes('uuid_bridge ')).length, 1);
  assert.equal(customerOf(transport)?.park_after_bridge, undefined);
  assert.equal(customerOf(transport)?.uuid_bridge_park_on_cancel, undefined);
  // the bridge was made but the rest was lost: the hold still ends with the next try
  customerOf(transport)!.park_after_bridge = 'true';
  assert.deepEqual(await adapter.execute(back), { confirmed: true });
  assert.equal(transport.commands.filter((value) => value.includes('uuid_bridge ')).length, 1);
  assert.equal(customerOf(transport)?.park_after_bridge, undefined);
});

const secondLeg = 'a0000000-0000-4000-8000-0000000000b1';
/** #1267 T5: the second Agent has no offer yet, so the request names their leg */
const consultCommand: ManagedVoiceDirectCommand = {
  ...holdCommand,
  type: 'consult.create',
  offerId: holdCommand.transferId!,
  blegUuid: secondLeg,
  agentId: 'a0000000-0000-4000-8000-0000000000b2',
  agentExtension: '1102',
  firstLegUuid: command.blegUuid,
  caller: '1101',
};
const consulting = async () => {
  const transport = new TalkingSwitch();
  const adapter = new FreeSwitchManagedVoiceAdapter(transport, 'fs-test', 'test.local');
  await adapter.execute({ ...holdCommand, consult: true });
  return { transport, adapter, sent: () => transport.commands.splice(0) };
};
const acting = (commands: string[]) =>
  commands.filter((value) => !/uuid_(exists|getvar)|global_/.test(value));

test('#1267 the second phone never takes a withheld number from the leg of the customer', async () => {
  const { adapter, sent } = await consulting();
  sent();
  await adapter.execute({ ...consultCommand, customerWithheld: true });
  const [ring] = acting(sent());
  assert.match(ring!, /origination_caller_id_number=1101,ignore_display_updates=true,/);
});

test('#1267 a consult rings the second Agent, joins the two, then joins the customer to the second', async () => {
  const { transport, adapter, sent } = await consulting();
  assert.equal(
    sent().some((value) => value.includes('uuid_record')),
    false,
    'the recording is paused by its owner, not closed',
  );
  assert.deepEqual(await adapter.execute(consultCommand), { confirmed: true });
  const [ring, tone] = acting(sent());
  assert.match(ring!, /^bgapi originate \{.*origination_caller_id_number=1101,.*\}user\/1102@/);
  assert.doesNotMatch(ring!, /ignore_display_updates/);
  assert.equal(
    tone,
    `api uuid_broadcast ${command.blegUuid} playback::tone_stream://%(2000,4000,440,480);loops=-1 aleg`,
  );
  assert.deepEqual(await adapter.execute(consultCommand), { confirmed: true });
  assert.deepEqual(acting(sent()), [], 'the same command rings nobody again');

  const join: ManagedVoiceDirectCommand = { ...consultCommand, type: 'consult.bridge' };
  assert.deepEqual(await adapter.execute(join), { confirmed: true });
  assert.deepEqual(acting(sent()), [
    `api uuid_setvar ${command.blegUuid} hangup_after_bridge false`,
    `api uuid_setvar ${secondLeg} hangup_after_bridge false`,
    `api uuid_break ${command.blegUuid} all`,
    `api uuid_bridge ${command.blegUuid} ${secondLeg}`,
  ]);
  assert.deepEqual(await adapter.execute(join), { confirmed: true });
  assert.deepEqual(acting(sent()), []);

  const handOver: ManagedVoiceDirectCommand = { ...consultCommand, type: 'transfer.bridge' };
  assert.deepEqual(await adapter.execute(handOver), { confirmed: true, customer: 'WITH_AGENT' });
  assert.equal(transport.channels.get(secondLeg)?.signal_bond, command.callUuid);
  assert.equal(transport.channels.get(secondLeg)?.hangup_after_bridge, 'true');
  assert.equal(customerOf(transport)?.park_after_bridge, undefined);
  sent();
  assert.deepEqual(await adapter.execute(handOver), { confirmed: true, customer: 'WITH_AGENT' });
  // the work of the second Agent starts now: the customer's leg names them, and nothing is joined again
  assert.deepEqual(
    await adapter.execute({ ...consultCommand, type: 'call.bridge', takenOver: true }),
    { confirmed: true },
  );
  assert.equal(customerOf(transport)?.dcontact_bleg_uuid, secondLeg);
  assert.equal(
    sent().some((value) => value.includes('uuid_bridge ')),
    false,
  );
});

test('#1267 the customer stays held when the Agent to join is gone, and goes only when FreeSWITCH says so', async () => {
  const back: ManagedVoiceDirectCommand = { ...holdCommand, type: 'transfer.bridge', back: true };
  const { transport, adapter } = await consulting();
  transport.channels.delete(command.blegUuid);
  assert.deepEqual(await adapter.execute(back), { confirmed: true, customer: 'HELD' });
  assert.equal(customerOf(transport)?.park_after_bridge, 'true');
  transport.channels.delete(command.callUuid);
  assert.deepEqual(await adapter.execute(back), { confirmed: true, customer: 'GONE' });

  // FreeSWITCH takes the command and nothing is joined: not an answer, and the customer is still kept
  const unread = await consulting();
  unread.transport.override = (action) => (action === 'uuid_bridge' ? '+OK' : undefined);
  assert.deepEqual(await unread.adapter.execute(back), { confirmed: false });
  assert.equal(customerOf(unread.transport)?.park_after_bridge, 'true');
  const refused = await consulting();
  refused.transport.override = (action) => (action === 'uuid_bridge' ? '-ERR' : undefined);
  await assert.rejects(refused.adapter.execute(back), /UNCONFIRMED/);
});

test('#1267 a consult command without its request or with a leg of another call is refused', async () => {
  const { transport, adapter } = await consulting();
  for (const values of [
    { transferId: undefined },
    { firstLegUuid: undefined },
    { firstLegUuid: 'x; hupall' },
    { firstLegUuid: secondLeg },
  ])
    await assert.rejects(adapter.execute({ ...consultCommand, ...values }), /INVALID_COMMAND/);
  await adapter.execute(consultCommand);
  transport.channels.get(command.blegUuid)!.dcontact_call_uuid = 'another call';
  await assert.rejects(
    adapter.execute({ ...consultCommand, type: 'consult.bridge' }),
    /SCOPE_MISMATCH/,
  );
});

test('#1365 a voice bot is reached over the tenant outside route with its caller ID; no route, no bot', async () => {
  const { esl } = callbackSwitch(command.blegUuid);
  const adapter = new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local', externalRoute);
  assert.deepEqual(await adapter.botRoute(command.tenantId, '0820000001'), {
    dialString: 'sofia/pstn-sim/0820000001@192.168.31.206:5060',
    variables: {
      origination_caller_id_number: '021000004',
      origination_caller_id_name: '021000004',
      absolute_codec_string: '^^:PCMU:PCMA',
      'sip_h_X-DContact-Domain': 'test.local',
      domain_name: 'test.local',
    },
  });
  assert.equal(
    await adapter.botRoute('00000000-0000-4000-8000-00000000ffff', '0820000001'),
    undefined,
  );
  assert.equal(
    await adapter.botRoute(command.tenantId, '+15551234567'),
    undefined,
    'country not allowed',
  );
  assert.equal(await adapter.botRoute(command.tenantId, '1201'), undefined);
  assert.equal(
    await new FreeSwitchManagedVoiceAdapter(esl, 'fs-test', 'test.local').botRoute(
      command.tenantId,
      '0820000001',
    ),
    undefined,
  );
});
