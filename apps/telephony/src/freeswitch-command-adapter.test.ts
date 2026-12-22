import assert from 'node:assert/strict';
import test from 'node:test';
import { FreeSwitchCommandAdapter, ORIGINATE_TTL_MS } from './freeswitch-command-adapter.js';

test('call.bridge bridges the parked UUID to the assigned softphone extension', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    {
      command: async (value) => {
        commands.push(value);
      },
    },
    'dcontact.local',
    'fs-bkk-02',
  );
  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'call.bridge',
    agentExtension: '1000',
  });
  assert.deepEqual(commands, ['api uuid_transfer call-100 bridge:user/1000@dcontact.local inline']);

  await adapter.hideCaller('call-100');
  assert.equal(
    commands.at(-1),
    'api uuid_setvar_multi call-100 effective_caller_id_number=anonymous;effective_caller_id_name=anonymous',
  );
});

test('call.collect starts voice recognition before DTMF fallback is requested by Router', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    {
      command: async (value) => {
        commands.push(value);
      },
    },
    'dcontact.local',
    'fs-bkk-02',
  );

  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'call.collect',
    inputMode: 'VOICE',
    prompt: 'Please say sales or support',
    timeoutSec: 5,
  } as never);

  assert.deepEqual(commands, [
    'api uuid_answer call-100',
    'api uuid_broadcast call-100 say:flite.slt:Please_say_sales_or_support aleg',
    'api uuid_broadcast call-100 detect_speech:pocketsphinx aleg',
  ]);
});

test('a command for another FreeSWITCH node is ignored', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    {
      command: async (value) => {
        commands.push(value);
      },
    },
    'dcontact.local',
    'fs-bkk-02',
  );
  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-03',
    type: 'call.bridge',
    agentExtension: '1000',
  });
  assert.deepEqual(commands, []);
});

test('sip.registration.flush removes only the revoked lease registration', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );

  await adapter.handle({
    type: 'sip.registration.flush',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    extension: '1000',
    sipDomain: 'tenant-a.voice.example',
    workSessionLeaseId: '5f39f3a4-3454-42a4-b5a0-d50f295912de',
  });

  assert.deepEqual(commands, [
    'api sofia profile internal flush_inbound_reg 1000@tenant-a.voice.example',
  ]);
});

test('#1176 phone.line.revoke drops the device registration and hangs up the user Phone calls', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );
  await adapter.handle({
    type: 'phone.line.revoke',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    sipDomain: 'tenant-a.voice.example',
    sipUsername: 'p0123456789abcdef0123456789abcdef',
    extension: '1300',
  });
  assert.deepEqual(commands, [
    'api sofia profile internal flush_inbound_reg p0123456789abcdef0123456789abcdef@tenant-a.voice.example',
    'api hupall NORMAL_CLEARING dcontact_phone_target 1300@tenant-a.voice.example',
  ]);
});

test('#1176 phone.line.revoke without an extension only drops the registration', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );
  await adapter.handle({
    type: 'phone.line.revoke',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    sipDomain: 'tenant-a.voice.example',
    sipUsername: 'p0123456789abcdef0123456789abcdef',
  });
  assert.deepEqual(commands, [
    'api sofia profile internal flush_inbound_reg p0123456789abcdef0123456789abcdef@tenant-a.voice.example',
  ]);
});

test('#1176 phone.line.revoke rejects an identity that is not a Phone line and touches nothing', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );
  await assert.rejects(
    adapter.handle({
      type: 'phone.line.revoke',
      vendor: 'freeswitch',
      telephonyNodeId: 'fs-bkk-02',
      sipDomain: 'tenant-a.voice.example',
      sipUsername: '1000',
      extension: '1300',
    }),
  );
  await assert.rejects(
    adapter.handle({
      type: 'phone.line.revoke',
      vendor: 'freeswitch',
      telephonyNodeId: 'fs-bkk-02',
      sipDomain: 'tenant-a.voice.example',
      sipUsername: 'p0123456789abcdef0123456789abcdef',
      extension: '1300 all',
    }),
  );
  assert.deepEqual(commands, []);
});

test('call.originate is disabled by default and neither resolves a target nor touches ESL', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter({
    command: async (value) => void commands.push(value),
  });
  await adapter.handle(
    {
      type: 'call.originate',
      vendor: 'freeswitch',
      telephonyNodeId: 'fs-local',
      deliveryId: 'dlv_opaque',
      providerRequestKey: 'prv_opaque',
      originationUuid: '6e9a4adf-1120-4a63-9e5b-89aecbf88b16',
      agentExtension: '1000',
      targetIdentityId: 'opaque-target',
    },
    '4a9f93f5-d25c-4c58-9ec7-b8ee811c7160',
  );
  assert.deepEqual(commands, []);
});

test('call.originate resolves only internal extensions and sends an opaque correlation to ESL', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
    undefined,
    {
      enabled: true,
      resolver: { resolve: async () => ({ extension: '1001' }) },
    },
  );
  await adapter.handle(
    {
      type: 'call.originate',
      vendor: 'freeswitch',
      telephonyNodeId: 'fs-bkk-02',
      deliveryId: 'dlv_opaque',
      providerRequestKey: 'prv_opaque',
      originationUuid: '6e9a4adf-1120-4a63-9e5b-89aecbf88b16',
      agentExtension: '1000',
      targetIdentityId: 'opaque-target',
    },
    '4a9f93f5-d25c-4c58-9ec7-b8ee811c7160',
  );
  assert.deepEqual(commands, [
    'bgapi originate {origination_uuid=6e9a4adf-1120-4a63-9e5b-89aecbf88b16,dcontact_tenant_id=4a9f93f5-d25c-4c58-9ec7-b8ee811c7160,dcontact_delivery_id=dlv_opaque,dcontact_provider_request_key=prv_opaque,origination_caller_id_number=1001,origination_caller_id_name=Outbound,sip_h_DContact-Outbound=true,ignore_display_updates=true,effective_caller_id_number=0000000000,effective_caller_id_name=0000000000}user/1000@dcontact.local &bridge(user/1001@dcontact.local)',
  ]);
});

test('call.originate on fs-solo drops a customer leg template other than the directory form without throwing, other nodes are unchanged', async () => {
  const originate = (node: string, targetDialTemplate?: string, agentTemplate?: string) => {
    const commands: string[] = [];
    const adapter = new FreeSwitchCommandAdapter(
      { command: async (value) => void commands.push(value) },
      'dcontact.local',
      node,
      agentTemplate,
      {
        enabled: true,
        resolver: { resolve: async () => ({ extension: '1990' }) },
        targetDialTemplate,
      },
    );
    const run = adapter.handle(
      {
        type: 'call.originate',
        vendor: 'freeswitch',
        telephonyNodeId: node,
        deliveryId: 'dlv_opaque',
        providerRequestKey: 'prv_opaque',
        originationUuid: '6e9a4adf-1120-4a63-9e5b-89aecbf88b16',
        agentExtension: '1000',
        targetIdentityId: 'opaque-target',
      },
      '4a9f93f5-d25c-4c58-9ec7-b8ee811c7160',
    );
    return { run, commands };
  };
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const ok = originate('fs-solo');
    await ok.run;
    assert.equal(ok.commands.length, 1);
    for (const [target, agent] of [
      ['sofia/gw/{extension}', undefined],
      [undefined, 'sofia/gw/{extension}'],
    ] as const) {
      const refused = originate('fs-solo', target, agent);
      await refused.run; // resolves: a throw would be retried forever by the command consumer
      assert.deepEqual(refused.commands, []);
    }
    assert.equal(logged.length, 2);
    assert.match(JSON.stringify(logged[0]), /SOLO_CUSTOMER_LEG_TEMPLATE_REFUSED/);
    // an empty or blank template is unset
    for (const empty of ['', '  ']) {
      const blank = originate('fs-solo', empty, empty);
      await blank.run;
      assert.equal(blank.commands.length, 1);
      assert.match(
        blank.commands[0]!,
        /user\/1000@dcontact.local &bridge\(user\/1990@dcontact.local\)/,
      );
    }
    const other = originate('fs-bkk-02', 'sofia/gw/{extension}');
    await other.run;
    assert.equal(other.commands.length, 1);
  } finally {
    console.error = original;
  }
});

test('call.cancel kills only the deterministic origination UUID when the voice gate is open', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
    undefined,
    { enabled: true },
  );
  await adapter.handle({
    type: 'call.cancel',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    callUuid: '6e9a4adf-1120-4a63-9e5b-89aecbf88b16',
    deliveryId: 'dlv_opaque',
    providerRequestKey: 'prv_opaque',
  });
  assert.deepEqual(commands, [
    'api uuid_kill 6e9a4adf-1120-4a63-9e5b-89aecbf88b16 ORIGINATOR_CANCEL',
  ]);
});

test('recording pause and resume preserve the recording path on the owning FreeSWITCH node', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );

  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'recording.pause',
    recordingPath: '/var/recordings/tenant-a/call-100.wav',
  } as never);
  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'recording.resume',
    recordingPath: '/var/recordings/tenant-a/call-100.wav',
  } as never);

  assert.deepEqual(commands, [
    'api uuid_record call-100 pause /var/recordings/tenant-a/call-100.wav',
    'api uuid_record call-100 resume /var/recordings/tenant-a/call-100.wav',
  ]);
});

test('recording announcement is sent before the telephony node starts its stereo recording', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );

  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'recording.announce',
    announcement: 'This call is recorded',
    language: 'en-US',
  } as never);
  await adapter.handle({
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'recording.start',
    recordingPath: '/var/recordings/tenant-a/call-100.wav',
    channelLayout: 'STEREO',
  } as never);

  assert.deepEqual(commands, [
    'api uuid_broadcast call-100 say:flite.slt:This_call_is_recorded aleg',
    'api uuid_setvar call-100 RECORD_STEREO true',
    'api uuid_record call-100 start /var/recordings/tenant-a/call-100.wav',
  ]);
});

test('PER_LEG queue records mono explicitly so the WAV matches the layout API expects', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-bkk-02',
  );

  await adapter.handle({
    callUuid: 'call-101',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    type: 'recording.start',
    recordingPath: '/var/recordings/tenant-a/call-101.wav',
    channelLayout: 'PER_LEG',
  } as never);

  assert.deepEqual(commands, [
    'api uuid_setvar call-101 RECORD_STEREO false',
    'api uuid_record call-101 start /var/recordings/tenant-a/call-101.wav',
  ]);
});

test('#1359 an originate that is stale or already cancelled is not run', async () => {
  const commands: string[] = [];
  const adapter = new FreeSwitchCommandAdapter(
    { command: async (value) => void commands.push(value) },
    'dcontact.local',
    'fs-local',
    undefined,
    { enabled: true, resolver: { resolve: async () => ({ extension: '1001' }) } },
  );
  const tenantId = '4a9f93f5-d25c-4c58-9ec7-b8ee811c7160';
  const common = {
    vendor: 'freeswitch' as const,
    telephonyNodeId: 'fs-local',
    deliveryId: 'dlv_opaque',
    providerRequestKey: 'prv_opaque',
  };
  const originate = (originationUuid: string, issuedAt: string) =>
    adapter.handle(
      {
        ...common,
        type: 'call.originate',
        originationUuid,
        agentExtension: '1000',
        targetIdentityId: 'opaque-target',
      },
      tenantId,
      issuedAt,
    );
  const stale = '11111111-1111-4111-8111-111111111111';
  await originate(stale, new Date(Date.now() - ORIGINATE_TTL_MS - 1_000).toISOString());
  assert.deepEqual(commands, []);
  assert.equal(adapter.isDropped(stale), true);

  const cancelled = '22222222-2222-4222-8222-222222222222';
  await adapter.handle({ ...common, type: 'call.cancel', callUuid: cancelled }, tenantId);
  await originate(cancelled, new Date().toISOString());
  assert.deepEqual(commands, [`api uuid_kill ${cancelled} ORIGINATOR_CANCEL`]);

  const fresh = '33333333-3333-4333-8333-333333333333';
  await originate(fresh, new Date().toISOString());
  assert.equal(commands.length, 2);
  assert.equal(adapter.isDropped(fresh), false);

  // only a command that was never handed to FreeSWITCH is known never to have called the customer
  assert.equal(adapter.isNeverRun(stale), true);
  assert.equal(adapter.isNeverRun(cancelled), true);
  assert.equal(adapter.originateFailed(fresh), true);
  assert.equal(adapter.isDropped(fresh), true);
  assert.equal(adapter.isNeverRun(fresh), false);
  // the same command delivered again, too late: the first run still happened
  await originate(fresh, new Date(Date.now() - ORIGINATE_TTL_MS - 1_000).toISOString());
  assert.equal(adapter.isNeverRun(fresh), false);
  // the job of an originate this process did not run
  assert.equal(adapter.originateFailed('44444444-4444-4444-8444-444444444444'), false);
});
