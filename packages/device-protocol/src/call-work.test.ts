import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FLOW_DATA_LIMIT, incomingCallWork, isEndedWork, parseFlowData } from './call-work.js';

test('flow data keeps the order and drops what cannot be shown', () => {
  assert.deepEqual(
    parseFlowData([
      { key: 'topic', label: 'Topic', value: 'billing' },
      { key: 'member', value: 1234567 },
      { key: 'vip', label: '', value: false },
      { key: 'topic', label: 'Again', value: 'twice' },
      { key: 'empty', label: 'Empty', value: '  ' },
      { key: 'object', label: 'Object', value: {} },
      { label: 'No key', value: 'x' },
      null,
    ]),
    [
      { key: 'topic', label: 'Topic', value: 'billing' },
      { key: 'member', label: 'member', value: '1234567' },
      { key: 'vip', label: 'vip', value: 'false' },
    ],
  );
  // an older server sends none
  assert.deepEqual(parseFlowData(undefined), []);
});

test('flow data is bounded, and a cut answer says so', () => {
  const many = Array.from({ length: 50 }, (_, n) => ({ key: `k${n}`, value: 'x'.repeat(500) }));
  const items = parseFlowData(many);
  assert.equal(items.length, FLOW_DATA_LIMIT);
  assert.equal(items[0]!.value, `${'x'.repeat(200)}…`);
  assert.equal(parseFlowData([{ key: 'k', value: 'x'.repeat(200) }])[0]!.value, 'x'.repeat(200));
});

const OFFER = '2026-12-16T03:00:20.000Z';
const work = (over: Record<string, unknown> = {}) => ({
  interaction: {
    id: 'i-1',
    state: 'ASSIGNED',
    direction: 'INBOUND',
    offerExpiresAt: OFFER,
    flowData: [{ key: 'topic', label: 'Topic', value: 'billing' }],
    ...over,
  },
});

test('only an incoming customer call in hand is the work of this call', () => {
  assert.deepEqual(incomingCallWork(work()), {
    interactionId: 'i-1',
    offer: OFFER,
    flowData: [{ key: 'topic', label: 'Topic', value: 'billing' }],
  });
  // answered: the expiry of the offer says nothing anymore
  assert.equal(incomingCallWork(work({ state: 'ACTIVE' }))?.offer, null);
  assert.equal(incomingCallWork(work({ state: 'WRAPUP' })), null);
  assert.equal(incomingCallWork(work({ direction: 'OUTBOUND' })), null);
  assert.equal(incomingCallWork({ interaction: null }), null);
  assert.equal(incomingCallWork(null), null);
  // an older server sends no flow data
  assert.deepEqual(incomingCallWork(work({ flowData: undefined }))?.flowData, []);
});

test('the call before does not show on the next one, but the same customer offered again does', () => {
  const ended = { interactionId: 'i-1', offer: OFFER };
  assert.equal(isEndedWork({ interactionId: 'i-1', offer: OFFER }, ended), true);
  assert.equal(isEndedWork({ interactionId: 'i-1', offer: null }, ended), true);
  assert.equal(
    isEndedWork({ interactionId: 'i-1', offer: '2026-12-16T03:00:55.000Z' }, ended),
    false,
  );
  assert.equal(isEndedWork({ interactionId: 'i-2', offer: null }, ended), false);
  assert.equal(isEndedWork({ interactionId: 'i-1', offer: null }, undefined), false);
});
