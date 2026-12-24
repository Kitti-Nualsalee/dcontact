import { parseEslEvent } from './esl-event.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeVoiceFlowEvent, VoiceFlowLine } from './voice-flow-line.js';

const call = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  telephonyNodeId: 'fs-1',
  callUuid: '22222222-2222-4222-8222-222222222222',
};

function line(reply: (command: string) => string = () => '+OK', files = ['/p/a.wav', '/p/b.wav']) {
  const sent: string[] = [];
  const bound: string[] = [];
  const flowLine = new VoiceFlowLine({
    esl: {
      request: async (command: string) => {
        sent.push(command);
        return reply(command);
      },
    } as never,
    prompts: { paths: async (_tenant, clips) => files.slice(0, clips.length) },
    bindCaller: async (tenantId) => void bound.push(tenantId),
    botRoute: async (_tenant, number) =>
      number === '0820000001'
        ? {
            dialString: `sofia/gateway/carrier/${number}`,
            variables: { origination_caller_id_number: '021000011' },
          }
        : undefined,
    log: () => undefined,
  });
  return { flowLine, sent, bound };
}

test('answers after the channel is checked against the tenant, and a star does not stop a prompt', async () => {
  const { flowLine, sent, bound } = line();
  assert.equal(await flowLine.answer(call), 'DONE');
  assert.deepEqual(bound, [call.tenantId]);
  assert.deepEqual(sent, [
    `api uuid_setvar ${call.callUuid} playback_terminators none`,
    `api uuid_answer ${call.callUuid}`,
  ]);
});

test('a prompt replaces what plays and carries its token', async () => {
  const { flowLine, sent } = line();
  assert.equal(await flowLine.play(call, { token: 'w1.2.0', clips: ['a', 'b'] }), 'PLAYING');
  assert.deepEqual(sent, [
    `api uuid_break ${call.callUuid} all`,
    `api uuid_broadcast ${call.callUuid} playback::{dcontact_play=w1.2.0}file_string:///p/a.wav!/p/b.wav aleg`,
  ]);
  await assert.rejects(flowLine.play(call, { token: 'x} evil', clips: ['a'] }), /INVALID_TOKEN/);
});

test('tells an unplayable prompt, a caller who left and a refused command apart', async () => {
  assert.equal(
    await line(undefined, []).flowLine.play(call, { token: 'w1', clips: ['a'] }),
    'UNPLAYABLE',
  );
  const gone = line((command) =>
    command.includes('uuid_exists')
      ? 'false'
      : command.includes('broadcast')
        ? '-ERR no such'
        : '+OK',
  );
  assert.equal(await gone.flowLine.play(call, { token: 'w1', clips: ['a'] }), 'GONE');
  const refused = line((command) =>
    command.includes('uuid_exists') ? 'true' : command.includes('broadcast') ? '-ERR bad' : '+OK',
  );
  await assert.rejects(refused.flowLine.play(call, { token: 'w1', clips: ['a'] }), /REFUSED/);
});

test('waiting repeats the files in one playback, or rings when there is nothing to play', async () => {
  const music = line();
  await music.flowLine.wait(call, ['a', 'b']);
  assert.equal(music.sent.at(-1)!.split('.wav').length - 1, 20);
  const none = line();
  await none.flowLine.wait(call, []);
  assert.match(none.sent.at(-1)!, /\{dcontact_play=waiting\}tone_stream:\/\/\S+ aleg$/);
  const lost = line(undefined, []);
  await lost.flowLine.wait(call, ['a']);
  assert.match(lost.sent.at(-1)!, /tone_stream/);
});

test('reads keys and our own sounds, nothing else', () => {
  const digit = normalizeVoiceFlowEvent(
    parseEslEvent(
      'Content-Type: text/event-plain\n\nEvent-Name: DTMF\nDTMF-Digit: %23\nCore-UUID: c\nEvent-Sequence: 7\n\n',
    )!,
    call,
  );
  assert.deepEqual(digit, { ...call, type: 'digit', inputId: 'c:7', digit: '#' });
  const stop = (token: string | undefined, status = 'done') =>
    normalizeVoiceFlowEvent(
      { 'Event-Name': 'PLAYBACK_STOP', dcontact_play: token, 'Playback-Status': status } as never,
      call,
    );
  assert.deepEqual(stop('w1.2.0'), {
    ...call,
    type: 'playback.ended',
    token: 'w1.2.0',
    completed: true,
  });
  assert.equal((stop('w1.2.0', 'break') as { completed: boolean }).completed, false);
  assert.equal(stop(undefined), undefined);
});

const leg = '33333333-3333-4333-8333-333333333333';
const session = '44444444-4444-4444-8444-444444444444';

test('a voice bot is dialled over the tenant route with only its session id; the leg is marked as the bot', async () => {
  const { flowLine, sent } = line((command) =>
    command.includes('uuid_exists')
      ? command.includes(leg)
        ? 'false'
        : 'true'
      : '+OK Job-UUID: x',
  );
  const bot = { legUuid: leg, sessionId: session, number: '0820000001', ringSec: 10 };
  assert.equal(await flowLine.dialBot(call, bot), 'DIALING');
  assert.equal(
    sent.at(-1),
    `bgapi originate {origination_caller_id_number=021000011,origination_uuid=${leg},originate_timeout=10,` +
      `sip_h_X-DContact-Session=${session},ignore_display_updates=true,park_timeout=960,execute_on_answer='sched_hangup +960 ALLOTTED_TIMEOUT',dcontact_bot_call=${call.callUuid}}sofia/gateway/carrier/0820000001 &park()`,
  );
  assert.ok(!sent.join('\n').includes('0812345678'), 'the caller number is not sent');
  // a number without a route, or a refused originate, is a bot that cannot be called
  assert.equal(await flowLine.dialBot(call, { ...bot, number: '0899999999' }), 'UNAVAILABLE');
  await assert.rejects(flowLine.dialBot(call, { ...bot, legUuid: 'x,evil=1' }), /INVALID_BOT/);
  const refused = line((command) =>
    command.startsWith('bgapi') ? '-ERR' : command.includes(leg) ? 'false' : 'true',
  );
  assert.equal(await refused.flowLine.dialBot(call, bot), 'UNAVAILABLE');
});

test('the bot is joined to the caller, who parks again when the bot leaves; a caller who leaves takes the bot along', async () => {
  const { flowLine, sent } = line((command) =>
    command.includes('uuid_exists') ? (command.includes(leg) ? 'false' : 'true') : '+OK',
  );
  await flowLine.dialBot(call, {
    legUuid: leg,
    sessionId: session,
    number: '0820000001',
    ringSec: 10,
  });
  sent.length = 0;
  assert.equal(await flowLine.bridgeBot(call, leg), true);
  assert.deepEqual(sent, [
    `api uuid_setvar ${call.callUuid} park_after_bridge true`,
    `api uuid_setvar ${call.callUuid} uuid_bridge_park_on_cancel true`,
    `api uuid_break ${call.callUuid} all`,
    `api uuid_bridge ${call.callUuid} ${leg}`,
  ]);
  sent.length = 0;
  // the end of another leg (one that answered late and was hung up) leaves the caller's settings alone
  await flowLine.botEnded(call, '55555555-5555-4555-8555-555555555555');
  assert.deepEqual(sent, []);
  await flowLine.botEnded(call, leg);
  assert.deepEqual(sent.slice(-2), [
    `api uuid_setvar ${call.callUuid} park_after_bridge`,
    `api uuid_setvar ${call.callUuid} uuid_bridge_park_on_cancel`,
  ]);
  sent.length = 0;
  await flowLine.callerGone(call.callUuid);
  assert.deepEqual(sent, [], 'an ended leg is not killed again');
  await flowLine.dialBot(call, {
    legUuid: leg,
    sessionId: session,
    number: '0820000001',
    ringSec: 10,
  });
  sent.length = 0;
  await flowLine.callerGone(call.callUuid);
  assert.deepEqual(sent, [`api uuid_kill ${leg}`]);
});

test("a bot leg tells only its answer and its end; its keys are not the caller's", () => {
  const event = (name: string) =>
    normalizeVoiceFlowEvent(
      {
        'Event-Name': name,
        'Unique-ID': leg,
        variable_dcontact_bot_call: call.callUuid,
        'DTMF-Digit': '1',
      } as never,
      call,
    );
  assert.deepEqual(event('CHANNEL_ANSWER'), {
    ...call,
    type: 'bot.leg',
    legUuid: leg,
    state: 'answered',
  });
  assert.deepEqual(event('CHANNEL_HANGUP_COMPLETE'), {
    ...call,
    type: 'bot.leg',
    legUuid: leg,
    state: 'ended',
  });
  assert.equal(event('DTMF'), undefined);
  assert.equal(event('CHANNEL_PARK'), undefined);
});

test('a bot leg that answers for a caller this process does not hold is hung up', async () => {
  const { flowLine, sent } = line();
  await flowLine.strayBot(leg);
  assert.deepEqual(sent, [`api uuid_kill ${leg}`]);
  await flowLine.strayBot('not-a-uuid');
  assert.equal(sent.length, 1);
});

test('#1365 the leg of a bot the caller talks to can be checked', async () => {
  const { flowLine } = line((command) =>
    command.includes('uuid_exists') ? (command.includes(leg) ? 'false' : 'true') : '+OK',
  );
  assert.equal(await flowLine.botAlive(call, leg), false);
  assert.equal(await flowLine.botAlive(call, session), true);
  await assert.rejects(flowLine.botAlive(call, 'x y'), /INVALID_BOT/);
});

test('#1372 6c a message: the prompt ends with a tone, then the caller alone is recorded up to its limit', async () => {
  const { flowLine, sent } = line();
  assert.equal(
    await flowLine.play(call, { token: 'w1.2.vm', clips: [], tone: true }),
    'PLAYING',
    'the tone alone asks for the message',
  );
  assert.equal(
    sent.at(-1),
    `api uuid_broadcast ${call.callUuid} playback::{dcontact_play=w1.2.vm}tone_stream://%(500,0,800) aleg`,
  );
  // no place to write messages on this node: the step fails instead of a silent line
  await assert.rejects(
    flowLine.recordVoicemail(call, {
      voicemailId: '33333333-3333-4333-8333-333333333333',
      maxSec: 30,
    }),
    /VOICEMAIL_UNAVAILABLE/,
  );

  const files: string[] = [];
  const recording = new VoiceFlowLine({
    esl: { request: async (command: string) => (sent.push(command), '+OK') } as never,
    prompts: { paths: async () => [] },
    bindCaller: async () => undefined,
    voicemailFile: async (tenantId, id) => {
      files.push(id);
      return `/rec/${tenantId}/voicemails/${id}.wav`;
    },
    log: () => undefined,
  });
  const voicemailId = '33333333-3333-4333-8333-333333333333';
  sent.length = 0;
  assert.equal(await recording.recordVoicemail(call, { voicemailId, maxSec: 30 }), 'RECORDING');
  await recording.stopVoicemail(call, voicemailId);
  const file = `/rec/${call.tenantId}/voicemails/${voicemailId}.wav`;
  assert.deepEqual(sent, [
    `api uuid_setvar ${call.callUuid} RECORD_STEREO false`,
    `api uuid_setvar ${call.callUuid} RECORD_READ_ONLY true`,
    `api uuid_record ${call.callUuid} start ${file} 30`,
    `api uuid_setvar ${call.callUuid} RECORD_READ_ONLY`,
    `api uuid_record ${call.callUuid} stop ${file}`,
  ]);
  await assert.rejects(
    recording.recordVoicemail(call, { voicemailId: '../x', maxSec: 30 }),
    /INVALID_VOICEMAIL/,
  );
  await assert.rejects(recording.recordVoicemail(call, { voicemailId, maxSec: 0 }), /INVALID/);
});

test('#1372 6d an outside number is dialled over the tenant route, joined for good, and goes with the caller', async () => {
  const { flowLine, sent } = line((command) =>
    command.includes('uuid_exists')
      ? command.includes(leg)
        ? 'false'
        : 'true'
      : '+OK Job-UUID: x',
  );
  const transfer = { legUuid: leg, number: '0820000001', ringSec: 30 };
  assert.equal(await flowLine.dialTransfer(call, transfer), 'DIALING');
  assert.equal(
    sent.at(-1),
    `bgapi originate {origination_caller_id_number=021000011,origination_uuid=${leg},originate_timeout=30,` +
      `ignore_display_updates=true,park_timeout=30,execute_on_answer='sched_hangup +14400 ALLOTTED_TIMEOUT',dcontact_bot_call=${call.callUuid}}sofia/gateway/carrier/0820000001 &park()`,
  );
  assert.equal(
    await flowLine.dialTransfer(call, { ...transfer, number: '0899999999' }),
    'UNAVAILABLE',
    'a number the tenant may not call',
  );
  await assert.rejects(
    flowLine.dialTransfer(call, { ...transfer, legUuid: 'x,evil=1' }),
    /INVALID_TRANSFER/,
  );
  await flowLine.dialTransfer(call, transfer);
  sent.length = 0;
  assert.equal(await flowLine.joinTransfer(call, leg), true);
  assert.deepEqual(sent, [
    `api uuid_setvar ${call.callUuid} park_after_bridge`,
    `api uuid_setvar ${call.callUuid} uuid_bridge_park_on_cancel`,
    `api uuid_setvar ${call.callUuid} hangup_after_bridge true`,
    `api uuid_break ${call.callUuid} all`,
    `api uuid_bridge ${call.callUuid} ${leg}`,
  ]);
  sent.length = 0;
  // its end leaves the caller as it is: the caller's line ends with it (hangup_after_bridge)
  await flowLine.botEnded(call, leg);
  assert.deepEqual(sent, []);
});

test('#1372 6d the line tells whether the outside leg is joined to the caller', async () => {
  let reply = call.callUuid;
  const { flowLine, sent } = line(() => reply);
  assert.equal(await flowLine.transferJoined(call, leg), true);
  assert.deepEqual(sent, [`api uuid_getvar ${leg} bridge_uuid`]);
  reply = '_undef_';
  assert.equal(await flowLine.transferJoined(call, leg), false);
  reply = '-ERR No such channel!';
  assert.equal(await flowLine.transferJoined(call, leg), false);
  reply = 'something odd';
  await assert.rejects(flowLine.transferJoined(call, leg), /TRANSFER_UNKNOWN/);
  await assert.rejects(flowLine.transferJoined(call, 'x y'), /INVALID_TRANSFER/);
});
