import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FLOW_DATA_LIMIT, incomingCallWork, parseFlowData } from './call-work.js';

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

test('flow data is bounded', () => {
  const many = Array.from({ length: 50 }, (_, n) => ({ key: `k${n}`, value: 'x'.repeat(500) }));
  const items = parseFlowData(many);
  assert.equal(items.length, FLOW_DATA_LIMIT);
  assert.equal(items[0]!.value.length, 200);
});

const work = (over: Record<string, unknown> = {}) => ({
  interaction: {
    id: 'i-1',
    state: 'ASSIGNED',
    direction: 'INBOUND',
    caller: '0812345678',
    flowData: [{ key: 'topic', label: 'Topic', value: 'billing' }],
    ...over,
  },
});

test('only the incoming call in hand from the same number is the work of this call', () => {
  assert.equal(incomingCallWork(work(), '+66812345678')?.interactionId, 'i-1');
  assert.equal(incomingCallWork(work({ state: 'ACTIVE' }), '0812345678')?.flowData.length, 1);
  // a Phone call from a colleague while customer work is in hand
  assert.equal(incomingCallWork(work(), '1001'), null);
  assert.equal(incomingCallWork(work({ state: 'WRAPUP' }), '0812345678'), null);
  assert.equal(incomingCallWork(work({ direction: 'OUTBOUND' }), '0812345678'), null);
  assert.equal(incomingCallWork({ interaction: null }, '0812345678'), null);
  assert.equal(incomingCallWork(null, '0812345678'), null);
});

test('a number that is not given does not rule the work out', () => {
  assert.ok(incomingCallWork(work({ caller: null }), '0812345678'));
  assert.ok(incomingCallWork(work({ caller: 'anonymous' }), ''));
  assert.deepEqual(incomingCallWork(work({ flowData: undefined }), '')?.flowData, []);
});
