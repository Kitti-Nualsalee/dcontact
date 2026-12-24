import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PARTICIPANT_PROTOCOL,
  parseParticipantReply,
  type ParticipantRequestV1,
} from './participant.js';
import { checkParticipantContract, checkVoiceParticipantContract } from './participant-contract.js';
import {
  parseSimulatorScript,
  sampleSimulatorScript,
  simulateParticipant,
} from './participant-simulator.js';

const expected = { sessionId: 's1', turn: 2 };

test('a valid reply is copied, with odd report fields dropped', () => {
  const parsed = parseParticipantReply(
    {
      sessionId: 's1',
      turn: 2,
      status: 'handoff',
      messages: [{ type: 'text', text: '  Hi  ' }],
      outputs: { intent: 'billing', verified: true, score: 0.5, empty: null },
      handoff: { reason: 'customer_request', summary: 'Wants a person' },
      sources: [{ articleId: 'kb1', title: 'Refunds' }, 'junk'],
      confidence: 3,
      extra: 'ignored',
    },
    expected,
  );
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok && parsed.reply, {
    sessionId: 's1',
    turn: 2,
    status: 'handoff',
    messages: [{ type: 'text', text: 'Hi' }],
    outputs: { intent: 'billing', verified: true, score: 0.5, empty: null },
    handoff: { reason: 'customer_request', summary: 'Wants a person' },
    sources: [{ articleId: 'kb1', title: 'Refunds' }],
  });
});

test('replies that do not follow the contract are refused with a reason', () => {
  const base = {
    sessionId: 's1',
    turn: 2,
    status: 'continue',
    messages: [{ type: 'text', text: 'x' }],
  };
  const cases: [unknown, string][] = [
    ['text', 'NOT_AN_OBJECT'],
    [{ ...base, sessionId: 'other' }, 'SESSION_MISMATCH'],
    [{ ...base, turn: 1 }, 'TURN_MISMATCH'],
    [{ ...base, status: 'transfer' }, 'STATUS_INVALID'],
    [{ ...base, messages: [] }, 'EMPTY_CONTINUE'],
    [{ ...base, messages: Array(6).fill({ type: 'text', text: 'x' }) }, 'MESSAGES_INVALID'],
    [{ ...base, messages: [{ type: 'image', url: 'x' }] }, 'MESSAGES_INVALID'],
    [{ ...base, messages: [{ type: 'text', text: 'x'.repeat(2001) }] }, 'MESSAGES_INVALID'],
    [
      { ...base, messages: [{ type: 'quickReplies', options: ['x'.repeat(21)] }] },
      'MESSAGES_INVALID',
    ],
    [{ ...base, outputs: { 'bad name': 1 } }, 'OUTPUTS_INVALID'],
    [{ ...base, outputs: { nested: { a: 1 } } }, 'OUTPUTS_INVALID'],
    [{ ...base, handoff: { summary: 5 } }, 'HANDOFF_INVALID'],
    [{ ...base, messages: [{ type: 'quickReplies', options: ['Yes'] }] }, 'MESSAGES_INVALID'],
    [{ ...base, messages: [{ type: 'text', text: 'a\u0000b' }] }, 'MESSAGES_INVALID'],
    [{ ...base, outputs: { intent: 'x\u0000y' } }, 'OUTPUTS_INVALID'],
    [{ ...base, handoff: { summary: 'a\u0000b' } }, 'HANDOFF_INVALID'],
  ];
  for (const [raw, error] of cases) {
    const parsed = parseParticipantReply(raw, expected);
    assert.equal(parsed.ok ? 'ok' : parsed.error, error, JSON.stringify(raw).slice(0, 80));
  }
});

test('the simulator passes the shared contract', async () => {
  const script = sampleSimulatorScript();
  const findings = await checkParticipantContract(async (request) =>
    simulateParticipant(script, request),
  );
  assert.deepEqual(findings, []);
});

test('the contract catches a participant that answers another turn or changes its answer', async () => {
  let calls = 0;
  const findings = await checkParticipantContract(async (request: ParticipantRequestV1) => {
    calls += 1;
    return {
      sessionId: request.sessionId,
      turn: request.turn === 2 ? 3 : 1,
      status: 'continue',
      messages: [{ type: 'text', text: `answer ${calls}` }],
    };
  });
  assert.deepEqual(
    findings.map((finding) => finding.scenario),
    [
      'the same turn sent again gets the same answer',
      'a customer message returns a valid reply for turn 2',
    ],
  );
});

test('the simulator answers by the first rule whose word is in the message', () => {
  const script = sampleSimulatorScript();
  const request = (text: string): ParticipantRequestV1 => ({
    protocol: PARTICIPANT_PROTOCOL,
    sessionId: 's',
    interactionId: 'i',
    channel: 'WEBCHAT',
    turn: 2,
    event: 'message',
    language: 'en',
    message: { type: 'text', text },
    deadlineMs: 1000,
  });
  assert.equal(simulateParticipant(script, request('Where is my ORDER?'))?.status, 'resolved');
  const handoff = simulateParticipant(script, request('a person please'));
  assert.equal(handoff?.status, 'handoff');
  assert.equal(handoff?.handoff?.summary, 'Customer asked for a person.');
  assert.equal(simulateParticipant(script, request('weather'))?.status, 'continue');
});

test('a simulator script is checked against what a reply may hold', () => {
  assert.equal(parseSimulatorScript(sampleSimulatorScript()).ok, true);
  const bad = { ...sampleSimulatorScript(), fallback: { status: 'continue', text: '' } };
  assert.deepEqual(parseSimulatorScript(bad), {
    ok: false,
    path: 'fallback',
    detail: 'fallback: messages[0] is invalid',
  });
  const noMatch = {
    ...sampleSimulatorScript(),
    rules: [{ match: [], status: 'resolved', text: 'x' }],
  };
  assert.equal(parseSimulatorScript(noMatch).ok, false);
});

test('#1365 a voice bot passes its contract with 202; one that answers continue or a final reply at once does not', async () => {
  const good = await checkVoiceParticipantContract(async (request) =>
    request.event === 'start' ? { status: 202, body: null } : { status: 200, body: {} },
  );
  assert.deepEqual(good, []);
  const chatty = await checkVoiceParticipantContract(async (request) => ({
    status: 200,
    body: { sessionId: request.sessionId, turn: request.turn, status: 'continue', messages: [] },
  }));
  assert.deepEqual(
    chatty.map((finding) => finding.problem),
    ['answered 200 with continue, not 202', 'answered 200 with continue, not 202'],
  );
});
