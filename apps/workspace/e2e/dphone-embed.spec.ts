import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import {
  ACCESS_TOKEN,
  DPHONE,
  dphoneFrame,
  HOST,
  ISSUER,
  messages,
  REFRESH_TOKEN,
  setup,
  signIn,
} from './embed-harness';
import { th } from './catalog';

for (const receiptMode of ['committed', 'racing'] as const) {
  test(`V1 recovery ${receiptMode}: sends the activity once and sends no note out to the CRM`, async ({
    page,
  }) => {
    const { server, frame } = await setup(page);
    const interactionId = '688c850d-5056-426f-9cb8-14af85521382';
    const note = 'Private note <b>not sent to CRM</b>';
    let commandReads = 0;
    const result = {
      interactionId,
      state: 'COMPLETED',
      policyVersion: 1,
      disposition: 'CUSTOMER_ASSISTED',
      note,
      recordedAt: '2026-10-17T07:00:00.000Z',
      legacy: false,
    };
    await page.context().route(`${DPHONE}/api/v1/workspace/agent/snapshot`, (route) =>
      route.fulfill({
        json: {
          capabilities: { voiceWrapupV1: 1 },
          agent: { id: 'agent-embed', displayName: 'Agent', extension: '1000', state: 'ACW' },
          interaction:
            server.state === 'NONE'
              ? null
              : {
                  id: interactionId,
                  state: server.state,
                  voiceWrapupPolicy: 'VOICE_NOTE_V1',
                  direction: 'INBOUND',
                  version: '3',
                  caller: null,
                  queue: null,
                  offerExpiresAt: '2099-01-01T00:00:20.000Z',
                  answeredAt: null,
                  endedAt: null,
                },
        },
      }),
    );
    await page.context().route('**/wrapup-v1', async (route) => {
      server.state = 'NONE';
      await route.abort('connectionreset');
    });
    await page.context().route('**/wrapup-result', (route) => route.fulfill({ json: result }));
    await page.context().route('**/wrapup-commands/*', (route) => {
      commandReads += 1;
      if (receiptMode === 'racing' && commandReads === 1)
        return route.fulfill({ status: 404, json: { code: 'COMMAND_NOT_FOUND' } });
      return route.fulfill({
        json: {
          status: 'COMMITTED',
          result: {
            interactionId,
            state: 'COMPLETED',
            policyVersion: 1,
            disposition: result.disposition,
            recordedAt: result.recordedAt,
          },
        },
      });
    });
    await signIn(page, frame);
    await frame.getByRole('button', { name: th('workspace:media.check') }).click();
    const dphone = frame.getByRole('region', { name: 'dphone' });
    await dphone.getByRole('button', { name: th('dphone:accept') }).click();
    server.state = 'WRAPUP';
    await dphone.getByRole('button', { name: th('dphone:hangup') }).click();
    await frame.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
    await frame.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill(note);
    await frame.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    await frame.getByRole('button', { name: th('workspace:wrapup.checkResult') }).click();
    await expect(frame.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
    await expect(frame.getByText(note, { exact: true })).toBeVisible();
    await expect(
      frame.getByText(th('workspace:wrapup.alreadyCompleted'), { exact: false }),
    ).toHaveCount(0);
    await expect
      .poll(async () =>
        (await messages(page)).filter((message) => message.type === 'dphone.activity'),
      )
      .toHaveLength(1);
    expect(JSON.stringify(await messages(page))).not.toContain(note);
    expect(commandReads).toBe(receiptMode === 'racing' ? 2 : 1);
  });
}

/**
 * E1.14 (#488): the dphone embedded in a host page on another origin — the harness is in `embed-harness.ts`
 */

test('origin not in the allowlist → dphone does not start and sends no message to the host', async ({
  page,
}) => {
  const { frame } = await setup(page, { hostOrigin: 'https://evil.example.test' });
  await expect
    .poll(() => dphoneFrame(page)?.evaluate(() => document.documentElement.dataset.embedState))
    .toBe('blocked');
  await expect(frame.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toHaveCount(0);
  expect(await messages(page)).toEqual([]);
});

test('embedded on the host: ready → popup login → lease embedded → incoming call screen-pop → answer → wrap-up → activity + ack; the token never leaves the iframe', async ({
  page,
}) => {
  const { server, frame } = await setup(page);
  await expect
    .poll(() => messages(page))
    .toContainEqual({
      v: 1,
      type: 'dphone.ready',
      capabilities: { screenPop: true, clickToCall: true, activity: true },
      screenPopLevel: 'ids',
    });

  await signIn(page, frame);
  await expect
    .poll(() => server.leaseBodies)
    .toContainEqual({ surface: 'embedded', hostOrigin: HOST });

  // the D1.15 dphone in the iframe — after checking audio devices the assigned call rings
  await frame.getByRole('button', { name: th('workspace:media.check') }).click();
  const dphone = frame.getByRole('region', { name: 'dphone' });
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.RINGING'),
  );
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.screenpop'))
    .toHaveLength(1);
  expect(server.screenPops[0]!.headers['x-work-session-lease-id']).toBe(server.lease);

  await dphone.getByRole('button', { name: th('dphone:accept') }).click();
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.ACTIVE'),
  );
  const sipBefore = await dphoneFrame(page).evaluate(() => window.__dcontactDphone?.sipSessionId());

  // call ends → WRAPUP → save → activity reaches the host, then the host acks
  server.state = 'WRAPUP';
  await dphone.getByRole('button', { name: th('dphone:hangup') }).click();
  await frame.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
  await frame.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect
    .poll(async () => (await messages(page)).filter((m) => m.type === 'dphone.activity'))
    .toHaveLength(1);
  const [activity] = (await messages(page)).filter((m) => m.type === 'dphone.activity');
  expect(activity).toMatchObject({
    v: 1,
    interactionId: 'interaction-embed-1',
    disposition: 'CUSTOMER_ASSISTED',
  });
  expect(sipBefore).toMatch(/[0-9a-f-]{36}/);
  // after ack the queue is empty (the iframe's sessionStorage has no pending entries)
  await expect
    .poll(() =>
      dphoneFrame(page).evaluate(() => sessionStorage.getItem('dphone.embed.activity.demo')),
    )
    .toBeNull();

  // the token does not appear in the host: postMessage, DOM, URL and the host's storage
  const hostSurface = await page.evaluate(() =>
    JSON.stringify({
      messages: (window as unknown as { __messages: unknown[] }).__messages,
      html: document.documentElement.outerHTML,
      url: location.href,
      local: { ...localStorage },
      session: { ...sessionStorage },
    }),
  );
  expect(hostSurface.includes(ACCESS_TOKEN)).toBe(false);
  expect(hostSurface.includes(REFRESH_TOKEN)).toBe(false);
  expect(server.authorization).toEqual(new Set([`Bearer ${ACCESS_TOKEN}`]));
});

test('click-to-call: the host can only fill in the number; the agent presses call → the Governance result reaches the host; a wrong origin/version message is handled', async ({
  page,
}) => {
  const { server, frame } = await setup(page);
  await signIn(page, frame);
  await expect.poll(() => server.lease).toBeTruthy();
  await expect
    .poll(() => messages(page))
    .toContainEqual(expect.objectContaining({ type: 'dphone.screenpop' }));

  // the host asks to call with a field trying to place the call itself → gets only prefilled, no server call
  await page.evaluate(() =>
    (window as unknown as { __send(m: unknown): void }).__send({
      v: 1,
      type: 'dphone.call',
      requestId: 'host-req-1',
      number: '081-234-5678',
      autoDial: true,
    }),
  );
  await expect
    .poll(() => messages(page))
    .toContainEqual({
      v: 1,
      type: 'dphone.call.result',
      requestId: 'host-req-1',
      status: 'prefilled',
      blocked: false,
    });
  expect(server.clickToCalls).toHaveLength(0);
  const prompt = frame.getByRole('region', { name: th('dphone:embedCall.label') });
  await expect(prompt.getByText('081-234-5678')).toBeVisible();

  await prompt.getByRole('button', { name: th('dphone:embedCall.dial'), exact: true }).click();
  await expect
    .poll(() => messages(page))
    .toContainEqual(
      expect.objectContaining({
        requestId: 'host-req-1',
        status: 'blocked',
        reasonCode: 'QUIET_HOURS',
      }),
    );
  expect(server.clickToCalls[0]!.headers['x-work-session-lease-id']).toBe(server.lease);
  await expect(prompt.getByText(th('dphone:embedCall.result.blocked'))).toBeVisible();
  await expect(prompt).toBeFocused();

  // an unsupported v → unsupported_version
  await page.evaluate(() =>
    (window as unknown as { __send(m: unknown): void }).__send({
      v: 2,
      type: 'dphone.call',
      requestId: 'host-req-2',
      number: '0812345678',
    }),
  );
  await expect
    .poll(() => messages(page))
    .toContainEqual({
      v: 1,
      type: 'dphone.error',
      code: 'unsupported_version',
      supportedVersions: [1],
      requestId: 'host-req-2',
    });
});

test('refresh token unusable during a call (revoke/reuse) → a bar asks to log in again, but the existing call and SIP session do not drop; axe has no serious/critical', async ({
  page,
}) => {
  const { frame } = await setup(page);
  await signIn(page, frame);
  await frame.getByRole('button', { name: th('workspace:media.check') }).click();
  const dphone = frame.getByRole('region', { name: 'dphone' });
  await dphone.getByRole('button', { name: th('dphone:accept') }).click();
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.ACTIVE'),
  );
  const embed = dphoneFrame(page);
  const sipBefore = await embed.evaluate(() => window.__dcontactDphone?.sipSessionId());

  // Keycloak rejects the refresh token (admin revoke / reuse / session cap), then trigger refresh immediately
  await page.context().unroute(`${ISSUER}/protocol/openid-connect/token`);
  await page.context().route(`${ISSUER}/protocol/openid-connect/token`, (route) =>
    route.fulfill({
      status: 400,
      json: { error: 'invalid_grant' },
      headers: { 'access-control-allow-origin': DPHONE },
    }),
  );
  await embed.evaluate(() => window.__dphoneEmbed?.auth?.refresh());
  await expect(frame.getByText(th('dphone:embedAuth.status.reauth'))).toBeVisible();
  await expect(frame.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toBeVisible();
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.ACTIVE'),
  );
  expect(await embed.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(sipBefore);

  const axe = await new AxeBuilder({ page }).analyze();
  expect(
    axe.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? '')).map((v) => v.id),
  ).toEqual([]);
});

test('deleting the origin during a call → the host channel stops immediately, but the existing call and SIP session do not drop', async ({
  page,
}) => {
  const { server, frame } = await setup(page);
  await signIn(page, frame);
  await frame.getByRole('button', { name: th('workspace:media.check') }).click();
  const dphone = frame.getByRole('region', { name: 'dphone' });
  await dphone.getByRole('button', { name: th('dphone:accept') }).click();
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.ACTIVE'),
  );
  const embed = dphoneFrame(page);
  const sipBefore = await embed.evaluate(() => window.__dcontactDphone?.sipSessionId());
  const messageCountBefore = (await messages(page)).length;

  server.sendWorkspaceEvent?.({ type: 'embed.origin.revoked', origin: HOST });
  await expect.poll(() => embed.evaluate(() => window.__dphoneEmbed?.lock.revoked)).toBe(true);
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.ACTIVE'),
  );
  expect(await embed.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(sipBefore);

  await page.evaluate(() =>
    (window as unknown as { __send(message: unknown): void }).__send({
      v: 1,
      type: 'dphone.call',
      requestId: 'revoked-origin-call',
      number: '0812345678',
    }),
  );
  await page.waitForTimeout(100);
  expect(await messages(page)).toHaveLength(messageCountBefore);
  expect(server.clickToCalls).toHaveLength(0);
});

test('#1359 a number outside the allowed list says so, not that dialling is off', async ({
  page,
}) => {
  const { server, frame } = await setup(page);
  server.state = 'NONE';
  server.dialUnavailable = 'VOICE_SCOPE_NOT_ALLOWLISTED';
  await signIn(page, frame);
  await expect.poll(() => server.lease).toBeTruthy();
  await page.evaluate(() =>
    (window as unknown as { __send(m: unknown): void }).__send({
      v: 1,
      type: 'dphone.call',
      requestId: 'host-req-scope',
      number: '1993',
    }),
  );
  await frame.getByRole('button', { name: th('dphone:embedCall.dial'), exact: true }).click();
  await expect(
    frame.getByText(th('dphone:embedCall.reason.VOICE_SCOPE_NOT_ALLOWLISTED')),
  ).toBeVisible();
});

test('#1359 in-page phone: the keyboard goes from the prompt to the call once it rings, and stays after Close', async ({
  page,
}) => {
  const { server, frame } = await setup(page);
  server.state = 'NONE';
  server.dialAccepted = true;
  await signIn(page, frame);
  await expect.poll(() => server.lease).toBeTruthy();
  const dial = async (requestId: string) => {
    await page.evaluate(
      (id) =>
        (window as unknown as { __send(m: unknown): void }).__send({
          v: 1,
          type: 'dphone.call',
          requestId: id,
          number: '1990',
        }),
      requestId,
    );
  };
  const prompt = frame.getByRole('region', { name: th('dphone:embedCall.label') });

  await dial('host-req-close');
  await prompt.getByRole('button', { name: th('dphone:embedCall.cancel') }).press('Enter');
  await expect(prompt).toHaveCount(0);
  await expect(frame.locator('.aw-embedded')).toBeFocused();

  await dial('host-req-ring');
  await prompt
    .getByRole('button', { name: th('dphone:embedCall.dial'), exact: true })
    .press('Enter');
  // the phone rings only now; the check is run without a key or pointer, which would mean the Agent moved on
  await expect(prompt).toHaveCount(0);
  await frame
    .getByRole('button', { name: th('workspace:media.check') })
    .evaluate((button: HTMLElement) => button.click());
  const dphone = frame.getByRole('region', { name: 'dphone' });
  await expect(dphone.getByRole('status', { name: 'dphone' })).toHaveText(
    th('dphone:phase.OUTGOING_RINGING'),
  );
  await expect(dphone.getByRole('button', { name: th('dphone:accept') })).toBeFocused();
});
