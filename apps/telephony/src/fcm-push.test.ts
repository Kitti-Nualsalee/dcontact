import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  FcmPushSender,
  phoneCallEndedMessage,
  phoneCallMessage,
  readFcmServiceAccount,
  serviceAccountAssertion,
  type FcmServiceAccount,
} from './fcm-push.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account: FcmServiceAccount = {
  project_id: 'dphone-test',
  client_email: 'sender@dphone-test.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const CALL = '0b5a3f0e-8a39-4d0a-9d8c-0d6f7a2f2c11';

test('the service account comes from base64 JSON, and a broken value fails loudly', () => {
  const encoded = Buffer.from(JSON.stringify({ ...account, type: 'service_account' })).toString(
    'base64',
  );
  assert.deepEqual(readFcmServiceAccount({ DPHONE_FCM_SERVICE_ACCOUNT_B64: encoded }), account);
  assert.equal(readFcmServiceAccount({}), undefined);
  assert.equal(readFcmServiceAccount({ DPHONE_FCM_SERVICE_ACCOUNT_B64: ' ' }), undefined);
  assert.throws(() => readFcmServiceAccount({ DPHONE_FCM_SERVICE_ACCOUNT_B64: 'bm90IGpzb24=' }));
  assert.throws(() =>
    readFcmServiceAccount({
      DPHONE_FCM_SERVICE_ACCOUNT_B64: Buffer.from('{"project_id":"x"}').toString('base64'),
    }),
  );
});

test('the assertion is an RS256 JWT for the messaging scope, signed by the service account', () => {
  const jwt = serviceAccountAssertion(account, 1_800_000_000);
  const [header, claims, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), {
    alg: 'RS256',
    typ: 'JWT',
  });
  assert.deepEqual(JSON.parse(Buffer.from(claims!, 'base64url').toString()), {
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: 1_800_000_000,
    exp: 1_800_003_600,
  });
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${claims}`);
  assert.ok(verifier.verify(publicKey, Buffer.from(signature!, 'base64url')));
});

test('a Phone call push is a data message carrying the call id only', () => {
  const body = phoneCallMessage('device-token', CALL);
  assert.deepEqual(body.message.data, { type: 'phone_call', callId: CALL });
  assert.equal(body.message.android.priority, 'HIGH');
  assert.equal(body.message.android.ttl, '30s');
  // a data message only: the app rings with its own full-screen notification and strings
  assert.equal('notification' in body.message, false);
  assert.equal('notification' in body.message.android, false);
});

test('the push that stops a ringing phone names the call and is a data message too', () => {
  const body = phoneCallEndedMessage('device-token', CALL);
  assert.deepEqual(body.message.data, { type: 'phone_call_end', callId: CALL });
  // one collapse key per call: an end queued for an offline phone replaces the ring
  assert.equal(body.message.android.collapse_key, CALL);
  assert.equal(phoneCallMessage('device-token', CALL).message.android.collapse_key, CALL);
  assert.equal(body.message.android.priority, 'HIGH');
  assert.equal('notification' in body.message, false);
});

function fakeFcm(sendStatuses: Array<{ status: number; body?: unknown }>) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  let sends = 0;
  const fetchFn = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    if (url.includes('oauth2')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    const reply = sendStatuses[Math.min(sends++, sendStatuses.length - 1)]!;
    return Response.json(reply.body ?? {}, { status: reply.status });
  };
  return { requests, fetchFn };
}

test('the sender reuses one access token and posts to the project of the service account', async () => {
  const fcm = fakeFcm([{ status: 200 }]);
  let now = 1_800_000_000_000;
  const sender = new FcmPushSender(account, fcm.fetchFn, () => now);
  assert.equal(await sender.phoneCall('t1', CALL), 'SENT');
  now += 30 * 60_000;
  assert.equal(await sender.phoneCall('t2', CALL), 'SENT');
  const tokenRequests = fcm.requests.filter((request) => request.url.includes('oauth2'));
  assert.equal(tokenRequests.length, 1);
  const sends = fcm.requests.filter((request) => request.url.includes('fcm.googleapis.com'));
  assert.equal(sends[0]!.url, 'https://fcm.googleapis.com/v1/projects/dphone-test/messages:send');
  assert.equal((sends[0]!.init.headers as Record<string, string>).authorization, 'Bearer at-1');
  // the token is refreshed before it runs out
  now += 30 * 60_000;
  await sender.phoneCall('t3', CALL);
  assert.equal(fcm.requests.filter((request) => request.url.includes('oauth2')).length, 2);
});

test('a token FCM does not know is UNREGISTERED; anything else is a FAILED try', async () => {
  const cases: Array<[{ status: number; body?: unknown }, string]> = [
    [
      { status: 404, body: { error: { details: [{ errorCode: 'UNREGISTERED' }] } } },
      'UNREGISTERED',
    ],
    [{ status: 400, body: { error: { details: [{ errorCode: 'INVALID_ARGUMENT' }] } } }, 'FAILED'],
    [
      { status: 400, body: { error: { details: [{ errorCode: 'UNREGISTERED' }] } } },
      'UNREGISTERED',
    ],
    [{ status: 400, body: {} }, 'FAILED'],
    [{ status: 503 }, 'FAILED'],
    [{ status: 429 }, 'FAILED'],
  ];
  for (const [reply, expected] of cases) {
    const sender = new FcmPushSender(account, fakeFcm([reply]).fetchFn, Date.now, () => undefined);
    assert.equal(await sender.phoneCall('t', CALL), expected, String(reply.status));
  }
  const down = new FcmPushSender(
    account,
    async () => {
      throw new Error('network down');
    },
    Date.now,
    () => undefined,
  );
  assert.equal(await down.phoneCall('t', CALL), 'FAILED');
});
