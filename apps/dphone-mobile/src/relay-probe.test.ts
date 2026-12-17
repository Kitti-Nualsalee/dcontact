import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN_ICE_WAIT_MS, RELAY_WAIT_MS, RelayProbe, type ProbeConnection } from './relay-probe';

const SERVERS = [{ urls: ['turn:turn.example:3478'], username: 'u', credential: 'c' }];

function harness(overrides: Partial<ProbeConnection> = {}) {
  const state = { now: 1_000, closed: 0, policy: '', local: 0 };
  const connection: ProbeConnection = {
    onicecandidate: null,
    createDataChannel: () => undefined,
    createOffer: async () => ({}),
    setLocalDescription: async () => void state.local++,
    close: () => void state.closed++,
    ...overrides,
  };
  const probe = new RelayProbe(
    SERVERS,
    (config) => {
      state.policy = config.iceTransportPolicy;
      return connection;
    },
    () => state.now,
  );
  return { state, connection, probe };
}

test('a relay that answered gets the full wait, however late the call is answered', () => {
  const { state, connection, probe } = harness();
  assert.equal(state.policy, 'relay');
  connection.onicecandidate?.({ candidate: {} });
  assert.equal(state.closed, 1);
  state.now += 15_000;
  assert.equal(probe.waitMs(), RELAY_WAIT_MS);
});

test('a silent relay: the time since the first ring counts against the wait', () => {
  const { state, probe } = harness();
  assert.equal(probe.waitMs(), RELAY_WAIT_MS);
  state.now += 2_000;
  assert.equal(probe.waitMs(), 3_000);
  state.now += 10_000;
  assert.equal(probe.waitMs(), MIN_ICE_WAIT_MS);
});

test('the end of gathering is not an answer of the relay', () => {
  const { state, connection, probe } = harness();
  connection.onicecandidate?.({ candidate: null });
  state.now += 10_000;
  assert.equal(probe.waitMs(), MIN_ICE_WAIT_MS);
});

test('stopping closes the connection once and starts no gathering afterwards', async () => {
  const { state, probe } = harness();
  probe.stop();
  probe.stop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([state.closed, state.local], [1, 0]);
});

test('a probe that cannot run never stops the call from being answered', async () => {
  const { state, probe } = harness({ createOffer: () => Promise.reject(new Error('no WebRTC')) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.closed, 1);
  assert.equal(probe.waitMs(), RELAY_WAIT_MS);
  const failed = new RelayProbe(SERVERS, () => {
    throw new Error('no WebRTC');
  });
  assert.equal(failed.waitMs() > 0, true);
});
