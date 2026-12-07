import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidatesReady, hasCandidate } from './ice-candidates';

const EMPTY = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const FULL = `${EMPTY}a=candidate:1 1 udp 1 10.0.2.16 5000 typ host\r\n`;

test('a description with an address is ready at once', async () => {
  assert.equal(hasCandidate(FULL), true);
  assert.equal(hasCandidate(EMPTY), false);
  assert.equal(hasCandidate(undefined), false);
  let reads = 0;
  await candidatesReady({
    sdp: () => (reads++, FULL),
    gathering: () => true,
    timeoutMs: 1000,
    stepMs: 1,
  });
  assert.equal(reads, 1);
});

test('gathering that completed early waits for its candidates', async () => {
  let reads = 0;
  let looks = 0;
  await candidatesReady({
    sdp: () => (++reads < 4 ? EMPTY : FULL),
    gathering: () => ++looks < 3,
    timeoutMs: 1000,
    stepMs: 1,
  });
  assert.equal(reads >= 4 && looks >= 4, true);
});

test('a phone that never gets an address still answers', async () => {
  let reads = 0;
  await candidatesReady({
    sdp: () => (reads++, EMPTY),
    gathering: () => false,
    timeoutMs: 5,
    stepMs: 1,
  });
  assert.equal(reads, 6);
});
