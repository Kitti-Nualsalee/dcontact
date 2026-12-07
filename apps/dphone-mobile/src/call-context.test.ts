import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentSnapshot } from './agent-api';
import { callContext, DIAL_WINDOW_MS, isDialed, sameNumber, type Dialed } from './call-context';

const interaction = (
  over: Partial<NonNullable<AgentSnapshot['interaction']>> = {},
): NonNullable<AgentSnapshot['interaction']> => ({
  id: 'i-1',
  state: 'ASSIGNED',
  caller: '0812345678',
  wrapupPolicy: 'LEGACY',
  outbound: true,
  callback: true,
  queue: 'Sales',
  ...over,
});
const dialed = (over: Partial<Dialed> = {}): Dialed => ({
  source: 'callback',
  at: 1000,
  name: 'Customer A',
  number: '+66812345678',
  note: 'Asked about the price',
  campaign: null,
  ...over,
});

test('numbers match in national and international form, short ones only exactly', () => {
  assert.ok(sameNumber('+66812345678', '081-234-5678'));
  assert.ok(sameNumber('1990', '1990'));
  assert.ok(!sameNumber('1990', '1991'));
  assert.ok(!sameNumber('1990', '0812341990'));
  assert.ok(!sameNumber('', ''));
});

test('a dial belongs only to the outbound call it made', () => {
  assert.ok(isDialed(dialed(), interaction(), 2000));
  assert.ok(isDialed(dialed({ source: 'preview' }), interaction({ callback: false }), 2000));
  // another kind of call, another number, a call from before or long after
  assert.ok(!isDialed(dialed(), interaction({ outbound: false }), 2000));
  assert.ok(!isDialed(dialed(), interaction({ callback: false }), 2000));
  assert.ok(!isDialed(dialed(), interaction({ caller: '0899999999' }), 2000));
  assert.ok(!isDialed(dialed(), interaction({ caller: null }), 2000));
  assert.ok(!isDialed(dialed(), interaction({ state: 'WRAPUP' }), 2000));
  assert.ok(!isDialed(dialed(), interaction(), 1001 + DIAL_WINDOW_MS));
  // a hidden number has nothing to compare
  assert.ok(isDialed(dialed({ number: null }), interaction(), 2000));
});

test('an outbound call shows the customer dialed, then the number, never the SIP name', () => {
  assert.deepEqual(callContext(interaction(), dialed(), 'hidden'), {
    outbound: true,
    peer: { number: '+66812345678', name: 'Customer A' },
    queue: 'Sales',
    campaign: null,
    note: 'Asked about the price',
  });
  assert.deepEqual(callContext(interaction(), undefined, 'hidden').peer, { number: '0812345678' });
  // what the team may not see stays hidden, although the snapshot has the number
  assert.deepEqual(
    callContext(interaction(), dialed({ name: null, number: null }), 'hidden').peer,
    {
      number: 'hidden',
    },
  );
});

test('an incoming call keeps the SIP caller and shows only the queue', () => {
  assert.deepEqual(callContext(interaction({ outbound: false, callback: false }), undefined, 'x'), {
    outbound: false,
    peer: undefined,
    queue: 'Sales',
    campaign: null,
    note: null,
  });
});
