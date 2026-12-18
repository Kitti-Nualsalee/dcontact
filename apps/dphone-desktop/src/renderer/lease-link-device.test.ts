import assert from 'node:assert/strict';
import test from 'node:test';
import { LeaseLink } from '../../../../packages/agent-work/src/lease-link';

const OLD = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

function link(deviceId: () => string | undefined) {
  const bodies: Record<string, unknown>[] = [];
  const holder = {
    leaseId: OLD,
    surface: 'workspace',
    hostOrigin: null,
    acquiredAt: '2026-12-18T09:00:00.000Z',
    busy: true,
    lapsed: true,
    takeoverable: true,
    wrapupCount: 2,
  };
  const created = new LeaseLink({
    apiUrl: 'https://api.example.test',
    authorizedFetch: async (_url, init) => {
      if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ holder }));
      bodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          leaseId: 'new',
          surface: 'dphone',
          hostOrigin: null,
          acquiredAt: '2026-12-18T09:00:00.000Z',
          expiresAt: '2026-12-18T09:01:00.000Z',
          ttlSeconds: 60,
          heartbeatSeconds: 20,
        }),
        { status: 201 },
      );
    },
    accessToken: async () => undefined,
    openSocket: () => {
      throw new Error('no socket in this test');
    },
    randomId: () => 'tab',
    busy: () => false,
    onState: () => undefined,
    voiceDeviceId: deviceId,
  });
  return { created, bodies };
}

test('the app sends its own Hub device when it takes over a lapsed lease', async () => {
  const { created, bodies } = link(() => 'device-1');
  created.start();
  await new Promise((resolve) => setImmediate(resolve));
  await created.takeover().catch(() => undefined);
  assert.equal(bodies.length, 1);
  assert.deepEqual(
    [bodies[0]!.surface, bodies[0]!.expectedLeaseId, bodies[0]!.voiceDeviceId],
    ['dphone', OLD, 'device-1'],
  );
  created.stop();
});

test('no device is sent while the app has none connected', async () => {
  const { created, bodies } = link(() => undefined);
  created.start();
  await new Promise((resolve) => setImmediate(resolve));
  await created.takeover().catch(() => undefined);
  assert.equal(bodies[0]!.voiceDeviceId, undefined);
  created.stop();
});
