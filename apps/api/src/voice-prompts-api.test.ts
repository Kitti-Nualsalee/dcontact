import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Module, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { FlowError } from './flow-errors.js';
import { PROMPT_LIMITS, promptWav } from './prompt-audio.js';
import { VOICE_PROMPTS, VoicePromptsController } from './voice-prompts-api.js';

class Identity implements CanActivate {
  canActivate(context: ExecutionContext) {
    context.switchToHttp().getRequest().gatewayIdentity = { tenantId: 'tenant', userId: 'user' };
    return true;
  }
}

test('reads the raw audio body, streams it back and answers closed error codes', async (t) => {
  const uploads: { input: unknown; file: Buffer }[] = [];
  const wav = promptWav(Buffer.alloc(PROMPT_LIMITS.maxMs * 16, 5));
  const prompts = {
    async upload(_actor: unknown, input: unknown, file: Buffer) {
      uploads.push({ input, file });
      return { id: 'new' };
    },
    async content() {
      return new Uint8Array(wav);
    },
    async remove() {
      throw new FlowError('IN_USE');
    },
  };
  class TestModule {}
  Module({
    controllers: [VoicePromptsController],
    providers: [
      { provide: VOICE_PROMPTS, useValue: prompts },
      { provide: APP_GUARD, useClass: Identity },
    ],
  })(TestModule);
  // the same options as main.ts: the JSON body parser must leave audio alone
  const app = await NestFactory.create(TestModule, { rawBody: true, logger: false });
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const url = `${await app.getUrl()}/api/v1/voice-prompts`;
  const post = (body: Buffer, type = 'audio/wav') =>
    fetch(`${url}?name=Main%20menu&language=th`, {
      method: 'POST',
      headers: { 'content-type': type },
      body: new Uint8Array(body),
    });

  assert.equal((await post(wav)).status, 201);
  assert.deepEqual(uploads[0]!.input, { name: 'Main menu', language: 'th' });
  assert.deepEqual(uploads[0]!.file, wav);
  assert.equal((await post(wav, 'audio/mpeg')).status, 415);
  assert.equal((await post(Buffer.alloc(0))).status, 400);
  assert.equal((await post(Buffer.alloc(PROMPT_LIMITS.uploadBytes + 1))).status, 413);
  assert.equal(uploads.length, 1);

  const content = await fetch(`${url}/some-id/content`);
  assert.equal(content.headers.get('content-type'), 'audio/wav');
  assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), wav);

  const refused = await fetch(`${url}/some-id`, { method: 'DELETE' });
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { code: string }).code, 'IN_USE');
});
