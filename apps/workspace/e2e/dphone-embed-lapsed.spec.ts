import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures';
import { th } from './catalog';
import { HOST, setup, signIn, type HubDevice } from './embed-harness';

/** #1340: the embed when the lease it held lapsed while its work kept it, and how an Agent ends work cleanly */

const DESKTOP: HubDevice = {
  deviceId: '11111111-1111-4111-8111-111111111111',
  kind: 'desktop',
  label: 'Office PC',
  online: true,
};

const lapsed = (extra: Record<string, unknown>) => ({
  leaseId: randomUUID(),
  surface: 'embedded',
  hostOrigin: HOST,
  acquiredAt: new Date(Date.now() - 600_000).toISOString(),
  busy: true,
  lapsed: true,
  ...extra,
});

test('embed: a lapsed lease with only a wrap-up left shows the move button above the wrap-up, and moving takes the lease', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'WRAPUP';
  server.lapsedHolder = lapsed({ wrapupCount: 1, takeoverable: true });
  await signIn(page, frame);
  const move = frame.getByRole('button', { name: th('workspace:lease.move') });
  await expect(move).toBeVisible();
  await expect(move).toBeEnabled();
  await expect(
    frame.getByText(th('workspace:lease.lapsedWrapups_other', { count: 1 })),
  ).toBeVisible();
  await move.click();
  await frame.getByRole('button', { name: th('workspace:lease.confirm') }).click();
  await expect.poll(() => server.takeovers).toHaveLength(1);
  expect(server.takeovers[0]).toMatchObject({ surface: 'embedded', hostOrigin: HOST });
  await expect(frame.getByRole('button', { name: th('workspace:lease.move') })).toHaveCount(0);
  await expect(frame.getByRole('button', { name: th('workspace:wrapup.assisted') })).toBeVisible();
});

test('embed: a lapsed lease with a call still open says so and offers no move', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ACTIVE';
  server.lapsedHolder = lapsed({});
  await signIn(page, frame);
  await expect(frame.getByText(th('workspace:lease.lapsedActive'))).toBeVisible();
  const move = frame.getByRole('button', { name: th('workspace:lease.move') });
  await expect(move).toBeDisabled();
  await expect(move).toHaveAccessibleDescription(th('workspace:lease.lapsedActive'));
  // there is no dphone window to open outside the owner window: the text must not send the Agent looking for one
  await expect(frame.getByText(/dphone window|หน้าต่าง dphone/)).toHaveCount(0);
  await expect(frame.getByRole('button', { name: th('workspace:lease.refresh') })).toBeEnabled();
});

test('embed: End work gives the lease back and offers to start again; it is not offered while a call is open', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ACTIVE';
  await signIn(page, frame);
  await expect(frame.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeEnabled();
  await expect(
    frame.getByRole('button', { name: th('workspace:agentStatus.endWork') }),
  ).toHaveCount(0);
  server.state = 'NONE';
  server.sendWorkspaceEvent?.({ type: 'voice_device.changed' });
  const lease = server.lease;
  const end = frame.getByRole('button', { name: th('workspace:agentStatus.endWork') });
  await expect(end).toBeVisible();
  await end.click();
  await expect.poll(() => server.releases).toEqual([lease]);
  expect(server.agentState).toBe('OFFLINE');
  await expect(frame.getByRole('button', { name: th('workspace:lease.start') })).toBeFocused();
  // starting again takes a new lease
  await frame.getByRole('button', { name: th('workspace:lease.start') }).click();
  await expect.poll(() => server.lease).toBeTruthy();
});
