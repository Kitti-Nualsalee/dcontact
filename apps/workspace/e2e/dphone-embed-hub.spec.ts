import { expect, test } from './fixtures';
import { th } from './catalog';
import { messages, setup, signIn, type HubDevice } from './embed-harness';

/** #1340 C1: with Device Hub on, the embed in a CRM holds the lease but the Agent's D-Phone carries the audio */

const DESKTOP: HubDevice = {
  deviceId: '11111111-1111-4111-8111-111111111111',
  kind: 'desktop',
  label: 'Office PC',
  online: true,
};

test('hub on: lease embedded, the Agent picks the D-Phone, answers and hangs up through the Hub; no audio in the page; screen-pop and activity still reach the host', async ({
  page,
}) => {
  const { server, frame } = await setup(page, { deviceHub: { devices: [DESKTOP] } });
  // no work in hand yet: switching the device is only possible then
  server.state = 'NONE';
  await signIn(page, frame);
  await expect
    .poll(() => server.leaseBodies)
    .toContainEqual({ surface: 'embedded', hostOrigin: 'https://crm.example.test' });
  await expect(frame.locator('[data-phone-control="device-hub"]')).toHaveCount(1);
  // the page itself never makes a call or asks for the microphone
  await expect(frame.locator('audio')).toHaveCount(0);
  await expect(frame.getByRole('button', { name: th('workspace:media.check') })).toHaveCount(0);
  await expect(frame.getByText(th('dphone:deviceHub.embedOpenApp'))).toHaveCount(0);

  await frame.getByRole('button', { name: th('dphone:deviceHub.use') }).click();
  await expect.poll(() => server.hubAttaches).toEqual([{ deviceId: DESKTOP.deviceId }]);

  server.state = 'ASSIGNED';
  server.sendWorkspaceEvent?.({ type: 'voice_device.changed' });
  // the call rings: the screen-pop reaches the host, and the answer goes to the device as a Hub command
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.screenpop'))
    .toHaveLength(1);
  await frame.getByRole('button', { name: th('dphone:deviceHub.accept'), exact: true }).click();
  await expect.poll(() => server.hubCommands.map((c) => c.body.action)).toEqual(['accept']);
  expect(server.hubCommands[0]!.headers['x-work-session-lease-id']).toBe(server.lease);
  server.sendWorkspaceEvent?.({ type: 'voice_device.changed' });
  await expect(frame.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeEnabled();

  server.state = 'WRAPUP';
  await frame.getByRole('button', { name: th('dphone:deviceHub.hangup') }).click();
  await expect
    .poll(() => server.hubCommands.map((c) => c.body.action))
    .toEqual(['accept', 'hangup']);
  server.sendWorkspaceEvent?.({ type: 'voice_device.changed' });
  await frame.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
  await frame.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.activity'))
    .toHaveLength(1);
});

test('hub on, no device online: tells the Agent to open the D-Phone desktop app', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [{ ...DESKTOP, online: false }] },
  });
  server.state = 'NONE';
  await signIn(page, frame);
  await expect(frame.getByText(th('dphone:deviceHub.embedOpenApp'))).toBeVisible();
});

test('hub on: reloading the CRM page keeps the lease and the device, and shows the live call', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ACTIVE';
  await signIn(page, frame);
  await expect(frame.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeEnabled();
  const lease = server.lease;
  expect(server.leaseBodies).toEqual([
    { surface: 'embedded', hostOrigin: 'https://crm.example.test' },
  ]);

  await page.reload();
  await expect.poll(() => server.leaseBodies.length, { timeout: 20_000 }).toBe(2);
  expect(server.leaseBodies[1]).toEqual({
    surface: 'embedded',
    hostOrigin: 'https://crm.example.test',
    resumeLeaseId: lease,
  });
  expect(server.lease).toBe(lease);
  const again = page.frameLocator('iframe[title="dphone"]');
  await expect(again.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeEnabled();
  // nothing took the device away or asked for another one
  expect(server.hubAttaches).toEqual([]);
});

test('hub off: the embed keeps the in-page phone', async ({ page }) => {
  const { frame } = await setup(page);
  await signIn(page, frame);
  await expect(frame.getByRole('button', { name: th('workspace:media.check') })).toBeVisible();
  await expect(frame.locator('[data-phone-control="device-hub"]')).toHaveCount(0);
});
