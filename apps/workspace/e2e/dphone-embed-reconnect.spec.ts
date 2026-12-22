import { expect, test } from './fixtures';
import { th } from './catalog';
import { setup, signIn, type HubDevice } from './embed-harness';

/** #1340: the lease heartbeats over the workspace session socket, so a dropped socket must be opened again */

const DESKTOP: HubDevice = {
  deviceId: '11111111-1111-4111-8111-111111111111',
  kind: 'desktop',
  label: 'Office PC',
  online: true,
};

const deviceHub = { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId };

/** heartbeats of the lease on a connection opened after the first one */
const laterBeats = (server: Awaited<ReturnType<typeof setup>>['server']) =>
  server.heartbeats.filter((beat) => beat.connection > 1 && beat.leaseId === server.lease).length;

test('embed: a dropped workspace session socket is opened again and the lease keeps beating', async ({
  page,
}) => {
  const { server, frame } = await setup(page, { deviceHub });
  server.heartbeatSeconds = 1;
  server.state = 'WRAPUP';
  await signIn(page, frame);
  await expect.poll(() => server.heartbeats.length).toBeGreaterThan(0);
  const lease = server.lease;
  await server.closeSocket!();
  await expect.poll(() => laterBeats(server), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(server.lease).toBe(lease);
});

test('embed: a socket dropped while the sign-in is over comes back after signing in again', async ({
  page,
}) => {
  const { server, frame } = await setup(page, { deviceHub });
  server.heartbeatSeconds = 1;
  server.state = 'WRAPUP';
  // the token is refreshed 30 seconds before it ends: this one is refused after a second
  server.tokenSeconds = 31;
  server.refreshRefused = true;
  await signIn(page, frame);
  await expect.poll(() => server.socketAuths.length).toBe(1);
  await expect(frame.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toBeVisible();
  await server.closeSocket!();
  server.tokenSeconds = 300;
  server.refreshRefused = false;
  await signIn(page, frame);
  await expect.poll(() => laterBeats(server), { timeout: 20_000 }).toBeGreaterThan(0);
  expect(server.socketAuths.every((id) => id === server.lease)).toBe(true);
});
