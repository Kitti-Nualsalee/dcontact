import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addRecord,
  CALL_LOG_LIMIT,
  CallTracker,
  cleanPeerText,
  formatDuration,
  isMissed,
  parseCallLog,
  sipCaller,
  todayStats,
  unseenMissed,
  type CallRecord,
} from './call-log.js';

const T0 = new Date(2026, 11, 3, 10, 0, 0).getTime();

test('an answered call records talk time from the moment it became active', () => {
  const tracker = new CallTracker();
  assert.equal(
    tracker.observe('RINGING', T0, { number: '0895550111', name: 'Customer' }),
    undefined,
  );
  assert.equal(tracker.observe('ACTIVE', T0 + 5_000), undefined);
  const record = tracker.observe('IDLE', T0 + 5_000 + 192_400);
  assert.deepEqual(record, {
    at: T0,
    number: '0895550111',
    name: 'Customer',
    answered: true,
    seconds: 192,
  });
});

test('a call that ends while ringing is not answered and has no talk time', () => {
  const tracker = new CallTracker();
  tracker.observe('RINGING', T0, { number: '0812224100' });
  const record = tracker.observe('IDLE', T0 + 20_000);
  assert.equal(record?.answered, false);
  assert.equal(record?.seconds, 0);
  assert.equal(record?.name, undefined);
});

test('idle without a call records nothing, and a repeated ring keeps the first start', () => {
  const tracker = new CallTracker();
  assert.equal(tracker.observe('IDLE', T0), undefined);
  tracker.observe('RINGING', T0, { number: '1' });
  tracker.observe('RINGING', T0 + 3_000, { number: '2' });
  assert.equal(tracker.observe('IDLE', T0 + 4_000)?.number, '1');
});

test('the log keeps the newest calls only', () => {
  let log: CallRecord[] = [];
  for (let i = 0; i < CALL_LOG_LIMIT + 5; i += 1)
    log = addRecord(log, { at: i, number: String(i), answered: true, seconds: 1 });
  assert.equal(log.length, CALL_LOG_LIMIT);
  assert.equal(log[0]?.number, String(CALL_LOG_LIMIT + 4));
});

test('a stored log drops entries that are not call records', () => {
  const raw = JSON.stringify([
    { at: 1, number: '1', answered: true, seconds: 3 },
    { at: 'x', number: '2', answered: true, seconds: 3 },
    { at: 2, number: '3', answered: false, seconds: 0, name: 7 },
  ]);
  assert.deepEqual(parseCallLog(raw), [{ at: 1, number: '1', answered: true, seconds: 3 }]);
  assert.deepEqual(parseCallLog('not json'), []);
  assert.deepEqual(parseCallLog('{"at":1}'), []);
});

test('today counts answered and missed calls of the same local day', () => {
  const log: CallRecord[] = [
    { at: T0, number: '1', answered: true, seconds: 100 },
    { at: T0 + 60_000, number: '2', answered: true, seconds: 200 },
    { at: T0 + 120_000, number: '3', answered: false, seconds: 0 },
    { at: T0 - 86_400_000, number: '4', answered: true, seconds: 999 },
  ];
  assert.deepEqual(todayStats(log, T0 + 3_600_000), {
    answered: 2,
    missed: 1,
    averageSeconds: 150,
  });
  assert.deepEqual(todayStats([], T0), { answered: 0, missed: 0, averageSeconds: 0 });
});

test('missed calls after the last visit count for the badge', () => {
  const log: CallRecord[] = [
    { at: 30, number: '1', answered: false, seconds: 0 },
    { at: 20, number: '2', answered: true, seconds: 5 },
    { at: 10, number: '3', answered: false, seconds: 0 },
  ];
  assert.equal(unseenMissed(log, 15), 1);
  assert.equal(unseenMissed(log, 0), 2);
});

test('durations read as m:ss and h:mm:ss', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(204), '3:24');
  assert.equal(formatDuration(3_725), '1:02:05');
});

test('caller text from SIP loses control characters and is cut short', () => {
  assert.equal(cleanPeerText(' Name\u0000\nX '), 'NameX');
  assert.equal(cleanPeerText('a'.repeat(60))?.length, 40);
  assert.equal(cleanPeerText('\u0007'), undefined);
  assert.equal(cleanPeerText(undefined), undefined);
});

test('caller text keeps Thai marks, drops piles of marks and never splits an emoji', () => {
  assert.equal(cleanPeerText('น้ำ'), 'น้ำ'); // allow-thai: two marks on one letter
  assert.equal(cleanPeerText('á́́́b'), 'á́b');
  const emoji = '\u{1F600}';
  assert.equal(cleanPeerText(`${'x'.repeat(39)}${emoji}${emoji}`), `${'x'.repeat(39)}${emoji}`);
});

test('a call turned down while ringing is declined, not missed', () => {
  const tracker = new CallTracker();
  tracker.observe('RINGING', T0, { number: '1' });
  tracker.markDeclined();
  const record = tracker.observe('IDLE', T0 + 3_000);
  assert.equal(record?.declined, true);
  assert.equal(record && isMissed(record), false);
  const log: CallRecord[] = [record!, { at: T0 + 1, number: '2', answered: false, seconds: 0 }];
  assert.deepEqual(todayStats(log, T0 + 10_000), { answered: 0, missed: 1, averageSeconds: 0 });
  assert.equal(unseenMissed(log, 0), 1);
});

test('a decline after the call was answered does not mark it declined', () => {
  const tracker = new CallTracker();
  tracker.observe('RINGING', T0, { number: '1' });
  tracker.observe('ACTIVE', T0 + 1_000);
  tracker.markDeclined();
  const record = tracker.observe('IDLE', T0 + 5_000);
  assert.equal(record?.declined, undefined);
  assert.equal(record?.answered, true);
});

test('a stored declined flag survives parsing and a wrong one drops the entry', () => {
  const raw = JSON.stringify([
    { at: 1, number: '1', answered: false, seconds: 0, declined: true },
    { at: 2, number: '2', answered: false, seconds: 0, declined: 'yes' },
  ]);
  assert.deepEqual(parseCallLog(raw), [
    { at: 1, number: '1', answered: false, seconds: 0, declined: true },
  ]);
});

test('a Phone call shows the number, never the marker the server puts in the name', () => {
  assert.deepEqual(sipCaller('0810000004', 'Phone'), {
    peer: { number: '0810000004' },
    phone: true,
  });
  // withheld: the app shows its own text for an unknown number
  assert.deepEqual(sipCaller('anonymous', 'Phone'), { peer: { number: '' }, phone: true });
});

test('#1359 a call the user dialled is marked outgoing and shows the number only', () => {
  assert.deepEqual(sipCaller('1990', 'Outbound', 'true'), {
    peer: { number: '1990', outgoing: true },
    phone: false,
  });
});

test('#1359 a trunk caller cannot make a call look outgoing by its display name', () => {
  assert.deepEqual(sipCaller('0810000004', 'Outbound'), {
    peer: { number: '0810000004', name: 'Outbound' },
    phone: false,
  });
});

test('#1359 an own dial is never missed or answered in the history, also when cancelled or stored', () => {
  const tracker = new CallTracker();
  const peer = { number: '1990', outgoing: true };
  tracker.observe('RINGING', 1_000, peer);
  const cancelled = tracker.observe('IDLE', 4_000)!;
  tracker.observe('RINGING', 5_000, peer);
  tracker.observe('ACTIVE', 6_000);
  const dialled = tracker.observe('IDLE', 66_000)!;
  const log = parseCallLog(JSON.stringify([dialled, cancelled]));
  assert.deepEqual(
    log.map((record) => [record.outgoing, isMissed(record)]),
    [
      [true, false],
      [true, false],
    ],
  );
  assert.deepEqual(todayStats(log, 66_000), { answered: 0, missed: 0, averageSeconds: 0 });
  assert.equal(unseenMissed(log, 0), 0);
});

test('a customer call keeps a real name and drops a repeated number or a withheld caller', () => {
  assert.deepEqual(sipCaller('0810000004', 'Somchai'), {
    peer: { number: '0810000004', name: 'Somchai' },
    phone: false,
  });
  assert.deepEqual(sipCaller('0810000004', '0810000004'), {
    peer: { number: '0810000004' },
    phone: false,
  });
  assert.deepEqual(sipCaller('anonymous', 'Anonymous'), { peer: { number: '' }, phone: false });
  assert.deepEqual(sipCaller(undefined, undefined), { peer: { number: '' }, phone: false });
  // the mobile app recognises a call the system makes by this name
  assert.equal(sipCaller('0810000004', 'Callback').peer.name, 'Callback');
  assert.equal(sipCaller('anonymous', 'Callback').peer.name, 'Callback');
});

test('a stored log loses the Phone marker but keeps real names', () => {
  const call = { at: 1, number: '0810000004', answered: true, seconds: 3 };
  assert.deepEqual(
    parseCallLog(
      JSON.stringify([
        { ...call, name: 'Phone' },
        { ...call, name: 'Somchai' },
      ]),
    ),
    [call, { ...call, name: 'Somchai' }],
  );
});
