import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FLOW_CALLBACKS, FlowCallbacksController } from './flow-callbacks-api.js';

test('hands the raw bytes and the signature to the service and answers only its code', async (t) => {
  const seen: { tenantId: string; connectionId: string; rawBody: Buffer; signature?: string }[] =
    [];
  const callbacks = {
    async receive(input: (typeof seen)[number]) {
      seen.push(input);
      return { status: 401, code: 'UNAUTHORIZED' };
    },
  };
  class TestModule {}
  Module({
    controllers: [FlowCallbacksController],
    providers: [{ provide: FLOW_CALLBACKS, useValue: callbacks }],
  })(TestModule);
  // the same options as main.ts: the signature is over the bytes received
  const app = await NestFactory.create(TestModule, { rawBody: true, logger: false });
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const body = '{"sessionId":"s",  "turn":1}';
  const response = await fetch(`${await app.getUrl()}/api/v1/flow-callbacks/t1/c1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dcontact-signature': 't=1,v1=ab' },
    body,
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { code: 'UNAUTHORIZED' });
  assert.equal(seen[0]!.rawBody.toString('utf8'), body);
  assert.equal(seen[0]!.signature, 't=1,v1=ab');
  assert.deepEqual([seen[0]!.tenantId, seen[0]!.connectionId], ['t1', 'c1']);
});
