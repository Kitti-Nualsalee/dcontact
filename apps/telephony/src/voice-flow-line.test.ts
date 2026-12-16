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
