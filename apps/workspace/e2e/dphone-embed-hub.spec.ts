import { expect, test } from './fixtures';
import { th } from './catalog';
import { messages, dphoneFrame, setup, signIn, type HubDevice } from './embed-harness';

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

test('hub on: while the embed takes its lease back mid-call it does not say work is elsewhere', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ACTIVE';
  await signIn(page, frame);
  await expect(frame.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeEnabled();
  // the reloaded page is not yet the leader of its origin, so it reads the holder (itself) before asking for it
  await dphoneFrame(page).evaluate(() =>
    localStorage.setItem(
      'dcontact.workspace.leader',
      JSON.stringify({ tabId: 'previous-page', heartbeatAt: Date.now() + 3_000 }),
    ),
  );
  await page.reload();
  const again = page.frameLocator('iframe[title="dphone"]');
  await expect(again.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeVisible();
  await expect(again.getByText(th('workspace:lease.resuming'))).toBeVisible();
  await expect(again.getByText(th('workspace:lease.heldTitle'))).toHaveCount(0);
  await expect.poll(() => server.leaseBodies.length, { timeout: 30_000 }).toBe(2);
});

test('hub off: the embed keeps the in-page phone', async ({ page }) => {
  const { frame } = await setup(page);
  await signIn(page, frame);
  await expect(frame.getByRole('button', { name: th('workspace:media.check') })).toBeVisible();
  await expect(frame.locator('[data-phone-control="device-hub"]')).toHaveCount(0);
});

test('hub on: an idle reload keeps the lease, the device and the open-for-calls state', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'NONE';
  server.agentState = 'AVAILABLE';
  await signIn(page, frame);
  await expect.poll(() => server.lease).toBeTruthy();
  const lease = server.lease;
  await expect(frame.getByRole('button', { name: th('dphone:deviceHub.release') })).toBeEnabled();
  await page.reload();
  await expect.poll(() => server.leaseBodies.length, { timeout: 20_000 }).toBe(2);
  expect(server.leaseBodies[1]).toMatchObject({ resumeLeaseId: lease });
  const again = page.frameLocator('iframe[title="dphone"]');
  await expect(again.getByText(th('dphone:deviceHub.attached'), { exact: true })).toBeVisible();
  await expect(again.getByRole('button', { name: th('workspace:availability.open') })).toHaveCount(
    0,
  );
  expect(server.hubAttaches).toEqual([]);
});

test('hub on: a ringing call shows the caller and queue, folds the device list and moves focus to hang up after answering', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: {
      devices: [
        DESKTOP,
        { ...DESKTOP, deviceId: '22222222-2222-4222-8222-222222222222', label: 'Laptop' },
        { ...DESKTOP, deviceId: '33333333-3333-4333-8333-333333333333', label: 'Phone' },
      ],
      attachedDeviceId: DESKTOP.deviceId,
    },
  });
  await signIn(page, frame);
  await expect(frame.getByRole('status', { name: th('dphone:deviceHub.embedCall') })).toContainText(
    '081-234-5678',
  );
  await expect(frame.getByRole('list', { name: th('dphone:deviceHub.listLabel') })).toHaveCount(0);
  const accept = frame.getByRole('button', { name: th('dphone:deviceHub.accept'), exact: true });
  await expect(accept).toBeInViewport();
  await accept.click();
  server.sendWorkspaceEvent?.({ type: 'voice_device.changed' });
  await expect(frame.getByRole('button', { name: th('dphone:deviceHub.hangup') })).toBeFocused();
});

test('#1359 hub on: a click-to-call is an outgoing call that follows the customer to wrap-up', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ASSIGNED';
  server.dialled = '1990';
  server.deviceCall = 'ACTIVE';
  await signIn(page, frame);
  const call = frame.getByRole('status', { name: th('dphone:deviceHub.embedCall') });
  await expect(call).toContainText(th('dphone:phase.OUTGOING_CALLING'));
  await expect(call).toContainText('1990');
  await expect(call).not.toContainText(th('dphone:deviceHub.embedRinging'));
  const button = (key: 'accept' | 'hangup' | 'mute') =>
    frame.getByRole('button', { name: th(`dphone:deviceHub.${key}`), exact: true });
  await expect(button('hangup')).toBeEnabled();
  await expect(button('mute')).toBeEnabled();
  await expect(button('accept')).toHaveCount(0);

  // no event reaches the page when the customer answers or hangs up: it reads the work itself
  server.state = 'ACTIVE';
  await expect(call).toContainText(th('dphone:deviceHub.embedActive'));
  server.state = 'WRAPUP';
  await frame.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
  await frame.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.activity'))
    .toEqual([expect.objectContaining({ direction: 'OUTBOUND' })]);
});

test('#1359 hub on: the Agent hangs up while the customer is still ringing', async ({ page }) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ASSIGNED';
  server.dialled = '1991';
  await signIn(page, frame);
  await frame.getByRole('button', { name: th('dphone:deviceHub.hangup'), exact: true }).click();
  await expect.poll(() => server.hubCommands.map((c) => c.body.action)).toEqual(['hangup']);
  await expect(frame.getByRole('status', { name: th('dphone:deviceHub.embedCall') })).toHaveCount(
    0,
  );
});

test('#1359 hub on: the next queue call arrives with the end of the dial: the host is told, no prompt covers the call', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ASSIGNED';
  server.dialled = '1991';
  server.dialOutcome = 'NO_ANSWER';
  await signIn(page, frame);
  const call = frame.getByRole('status', { name: th('dphone:deviceHub.embedCall') });
  await expect(call).toContainText('1991');
  // the page never reads a moment without a call
  server.interactionId = 'interaction-embed-2';
  server.dialled = undefined;
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.call.ended'))
    .toEqual([
      expect.objectContaining({ interactionId: 'interaction-embed-1', outcome: 'no_answer' }),
    ]);
  await expect(call).toContainText('081-234-5678');
  await expect(frame.getByRole('region', { name: th('dphone:embedCall.label') })).toHaveCount(0);
});

test('#1359 hub on: the reason of a dial that failed never takes the keyboard from the CRM page, and the next call closes it', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ASSIGNED';
  server.dialled = '1991';
  server.dialOutcome = 'BUSY';
  server.dialOutcomeDelayMs = 1_200;
  await signIn(page, frame);
  const call = frame.getByRole('status', { name: th('dphone:deviceHub.embedCall') });
  await expect(call).toContainText('1991');
  const note = page.locator('#crm-note');
  await note.focus();
  server.state = 'NONE';
  const prompt = frame.getByRole('region', { name: th('dphone:embedCall.label') });
  await expect(prompt).toContainText(th('dphone:dial.notConnected').replace('{{number}}', '1991'));
  await expect(prompt).toContainText(th('dphone:dial.busy').replace('{{number}}', '1991'));
  await expect(note).toBeFocused();

  server.interactionId = 'interaction-embed-2';
  server.dialled = undefined;
  server.state = 'ASSIGNED';
  server.sendWorkspaceEvent?.({ type: 'voice_device.changed' });
  await expect(call).toContainText('081-234-5678');
  await expect(prompt).toHaveCount(0);
});

test('#1359 hub on: the prompt gives way to the call, and an unanswered call is said and can be repeated', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'NONE';
  server.dialAccepted = true;
  server.deviceCall = 'RINGING';
  await signIn(page, frame);
  await expect.poll(() => server.lease).toBeTruthy();
  await page.evaluate(() =>
    (window as unknown as { __send(m: unknown): void }).__send({
      v: 1,
      type: 'dphone.call',
      requestId: 'host-req-dial',
      number: '1991',
    }),
  );
  const prompt = frame.getByRole('region', { name: th('dphone:embedCall.label') });
  await prompt.getByRole('button', { name: th('dphone:embedCall.dial'), exact: true }).click();

  const call = frame.getByRole('status', { name: th('dphone:deviceHub.embedCall') });
  await expect(call).toContainText(th('dphone:phase.OUTGOING_RINGING'));
  await expect(prompt).toHaveCount(0);
  await expect(call).toBeFocused();

  server.dialOutcome = 'NO_ANSWER';
  server.state = 'NONE';
  await expect(prompt).toContainText('1991');
  await expect(prompt).toContainText(th('dphone:dial.noAnswer').replace('{{number}}', '1991'));
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.call.ended'))
    .toEqual([expect.objectContaining({ requestId: 'host-req-dial', outcome: 'no_answer' })]);
  await expect(prompt).toBeFocused();
  await prompt.getByRole('button', { name: th('dphone:dial.again') }).click();
  await expect(
    prompt.getByRole('button', { name: th('dphone:embedCall.dial'), exact: true }),
  ).toBeFocused();
  expect(server.clickToCalls).toHaveLength(1);
});

test('#1359 hub on: answering an own dial by keyboard leaves the keyboard on Hang up', async ({
  page,
}) => {
  const { server, frame } = await setup(page, {
    deviceHub: { devices: [DESKTOP], attachedDeviceId: DESKTOP.deviceId },
  });
  server.state = 'ASSIGNED';
  server.dialled = '1990';
  server.deviceCall = 'RINGING';
  await signIn(page, frame);
  const answer = frame.getByRole('button', { name: th('dphone:deviceHub.accept'), exact: true });
  await expect(answer).toBeEnabled();
  await answer.press('Enter');
  await expect(answer).toHaveCount(0);
  await expect(
    frame.getByRole('button', { name: th('dphone:deviceHub.hangup'), exact: true }),
  ).toBeFocused();
});
