import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentSnapshot } from './agent-api';
import {
  callContext,
  CallMatcher,
  DIAL_WINDOW_MS,
  isDialed,
  ringingContext,
  sameNumber,
  type Dialed,
} from './call-context';

const interaction = (
  over: Partial<NonNullable<AgentSnapshot['interaction']>> = {},
): NonNullable<AgentSnapshot['interaction']> => ({
  id: 'i-1',
  state: 'ASSIGNED',
  caller: '0812345678',
  offer: null,
  wrapupPolicy: 'LEGACY',
  outbound: true,
  callback: true,
  queue: 'Sales',
  flowData: [],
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
    flowData: [],
    customer: null,
  });
  assert.deepEqual(callContext(interaction(), undefined, 'hidden').peer, { number: '0812345678' });
  assert.deepEqual(callContext(interaction({ caller: null }), undefined, 'hidden').peer, {
    number: 'hidden',
  });
  // what the team may not see stays hidden, also from a server that still sends the number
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
    flowData: [],
    customer: null,
  });
});

test('the Cus360 customer shows only when the work item is linked', () => {
  const incoming = interaction({ outbound: false, callback: false });
  assert.deepEqual(
    callContext(incoming, undefined, 'x', { status: 'linked', name: 'Somchai', company: 'ACME' })
      .customer,
    { name: 'Somchai', company: 'ACME' },
  );
  for (const customer of [{ status: 'unlinked' }, { status: 'unavailable' }, undefined] as const)
    assert.equal(callContext(incoming, undefined, 'x', customer).customer, null);
});

test('the first moment of ringing already shows the customer dialed here, hidden ones stay hidden', () => {
  const sip = { number: '0812345678', name: 'Callback' };
  assert.equal(ringingContext(sip, dialed(), 'hidden', 2000)?.peer?.name, 'Customer A');
  assert.deepEqual(
    ringingContext(sip, dialed({ name: null, number: null }), 'hidden', 2000)?.peer,
    { number: 'hidden' },
  );
  // an ordinary caller, another number, an old dial or no dial
  assert.equal(ringingContext({ number: '0812345678' }, dialed(), 'x', 2000), undefined);
  assert.equal(ringingContext({ ...sip, number: '0899999999' }, dialed(), 'x', 2000), undefined);
  assert.equal(ringingContext(sip, dialed(), 'x', 1001 + DIAL_WINDOW_MS), undefined);
  assert.equal(ringingContext(sip, undefined, 'x', 2000), undefined);
});

test('a dial belongs to one call and stays with it until its wrap-up is saved', () => {
  const matcher = new CallMatcher();
  const mine = dialed({ number: null });
  assert.equal(matcher.update('IDLE', interaction(), mine, 2000).dialed, mine);
  assert.equal(matcher.update('RINGING', interaction(), mine, 2000).dialed, mine);
  assert.equal(
    matcher.update('ACTIVE', interaction({ state: 'ACTIVE' }), mine, 500_000).dialed,
    mine,
  );
  assert.equal(
    matcher.update('IDLE', interaction({ state: 'WRAPUP' }), mine, 500_000).dialed,
    mine,
  );
  // the next call of the same kind, e.g. dialed from Workspace
  const next = matcher.update('RINGING', interaction({ id: 'i-2' }), mine, 3000);
  assert.equal(next.dialed, undefined);
  assert.equal(next.unused, undefined);
});

test('a snapshot left from the phone call before is not used for the new call', () => {
  const matcher = new CallMatcher();
  assert.ok(matcher.update('ACTIVE', interaction({ state: 'ACTIVE' }), undefined, 2000).fresh);
  matcher.update('IDLE', interaction({ state: 'ACTIVE' }), undefined, 2000);
  const again = () => matcher.update('RINGING', interaction({ state: 'ACTIVE' }), undefined, 2000);
  assert.equal(again().fresh, false);
  assert.equal(again().fresh, false);
  assert.ok(matcher.update('RINGING', interaction({ id: 'i-2' }), undefined, 2000).fresh);
});

test('what the voice flow gathered shows on the incoming call it belongs to', () => {
  const flowData = [{ key: 'member', label: 'Member number', value: '1234567' }];
  const incoming = interaction({ outbound: false, callback: false, flowData });
  assert.deepEqual(callContext(incoming, undefined, 'x').flowData, flowData);
  // the wrap-up of the same call still shows it
  assert.deepEqual(
    callContext({ ...incoming, state: 'WRAPUP' }, undefined, 'x').flowData,
    flowData,
  );
});

test('a call nobody answered that is offered to the same Agent again is this call', () => {
  const matcher = new CallMatcher();
  const first = interaction({ offer: '2026-12-16T03:00:20.000Z' });
  const second = interaction({ offer: '2026-12-16T03:00:55.000Z' });
  assert.ok(matcher.update('RINGING', first, undefined, 2000).fresh);
  matcher.update('IDLE', first, undefined, 2000);
  // the snapshot read before the new offer
  assert.equal(matcher.update('RINGING', first, undefined, 2000).fresh, false);
  assert.ok(matcher.update('RINGING', second, undefined, 2000).fresh);
  // answered: the snapshot names no offer anymore
  const active = interaction({ state: 'ACTIVE' });
  assert.ok(matcher.update('ACTIVE', active, undefined, 2000).fresh);
  matcher.update('IDLE', active, undefined, 2000);
  assert.equal(matcher.update('RINGING', active, undefined, 2000).fresh, false);
  assert.equal(matcher.update('RINGING', second, undefined, 2000).fresh, false);
});
