import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

// #1123: FreeSWITCH drops an inbound ESL connection that does not answer auth/request in about 25 seconds, while joining
// the Kafka command group after a restart can take about 30 seconds. main.ts must open the ESL socket only after the
// consumer is created and the data listeners are attached, or every restart misses the auth window and loops
test('telephony connects to ESL only after the Kafka consumer and the ESL data listeners are ready', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/main.ts'), 'utf8');
  assert.equal(
    source.includes('net.createConnection('),
    false,
    'the socket must not connect when created',
  );
  const consumer = source.indexOf('await createConsumer<');
  const listeners = source.lastIndexOf("socket.on('data'");
  const connect = source.indexOf('socket.connect({ host, port })');
  assert.ok(consumer > 0 && listeners > 0 && connect > 0);
  assert.ok(connect > consumer, 'connect after the consumer joined');
  assert.ok(connect > listeners, 'connect after the data listeners are attached');
});
