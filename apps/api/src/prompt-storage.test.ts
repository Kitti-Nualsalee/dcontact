import assert from 'node:assert/strict';
import test from 'node:test';
import { configuredPromptStorage } from './prompt-storage.js';

const env = { S3_BUCKET_PROMPTS: 'prompts-test' };

/** Answers each S3 command in turn: an Error is thrown, anything else is returned. */
function client(...answers: unknown[]) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  const send = async (command: { constructor: { name: string }; input: never }) => {
    sent.push({ name: command.constructor.name, input: command.input });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { sent, storage: configuredPromptStorage(env, { send } as never) };
}
const s3Error = (name: string) => Object.assign(new Error(name), { name });

test('creates a missing bucket once and stores the file, also when another process was first', async () => {
  for (const created of [{}, s3Error('BucketAlreadyOwnedByYou'), s3Error('BucketAlreadyExists')]) {
    const { sent, storage } = client(s3Error('NoSuchBucket'), created, {});
    await storage.put('tenant/id.wav', Buffer.from('x'));
    assert.deepEqual(
      sent.map((command) => command.name),
      ['PutObjectCommand', 'CreateBucketCommand', 'PutObjectCommand'],
    );
    assert.ok(sent.every((command) => command.input.Bucket === 'prompts-test'));
  }
});

test('does not create a bucket for any other failure', async () => {
  const { sent, storage } = client(s3Error('AccessDenied'));
  await assert.rejects(storage.put('tenant/id.wav', Buffer.from('x')), /AccessDenied/);
  assert.equal(sent.length, 1);
});

test('refuses a stored object that is empty or larger than a prompt can be', async () => {
  for (const ContentLength of [0, 100_000_000]) {
    const { storage } = client({ Body: {}, ContentLength });
    await assert.rejects(storage.get('tenant/id.wav'), /Invalid stored prompt file/);
  }
});
