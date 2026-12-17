import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

// #1123: FreeSWITCH drops an inbound ESL connection that does not answer auth/request in about 25 seconds. #1315:
// joining the Kafka command group after a kill takes about 30 seconds, and the calls that wait for Telephony cannot.
// scripts/telephony-start-acceptance.mjs tries both against real FreeSWITCH and Kafka
test('telephony connects to ESL once the data listeners are ready, without waiting for Kafka', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/main.ts'), 'utf8');
  assert.equal(
    source.includes('net.createConnection('),
    false,
    'the socket must not connect when created',
  );
  const joining = source.indexOf('const joining = createConsumer<');
  const joined = source.indexOf('await joining');
  const listeners = source.lastIndexOf("socket.on('data'");
  const connect = source.indexOf('\n  socket.connect({ host, port })');
  assert.ok(joining > 0 && joined > 0 && listeners > 0 && connect > 0);
  assert.ok(connect > listeners, 'connect after the data listeners are attached');
  assert.ok(connect < joined, 'connect before waiting for the group');
});
