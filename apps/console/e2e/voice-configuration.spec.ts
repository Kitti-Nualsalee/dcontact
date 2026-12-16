import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { th } from './support/catalog';
import { homeNavigation } from './support/home-navigation.js';

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const queueId = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
const teamId = '7a33ac96-d87d-4ca4-ab75-f27e40e943bf';
const userId = '7a33ac96-d87d-4ca4-ab75-f27e40e943b1';
const skillId = '7a33ac96-d87d-4ca4-ab75-f27e40e943b2';
const destinationId = '7a33ac96-d87d-4ca4-ab75-f27e40e943b3';
const legacySkillId = '7a33ac96-d87d-4ca4-ab75-f27e40e943b4';
const backupId = '7a33ac96-d87d-4ca4-ab75-f27e40e943b5';
const distribution = {
  offerTimeoutSec: 20,
  noAnswerRestSec: 0,
  maxWaitSec: 60,
  limitAction: 'HANGUP',
  overflowQueueId: null as string | null,
  routingStrategy: 'LONGEST_AVAILABLE_IDLE',
  priority: 0,
  slaThresholdSec: 20,
  slaTargetPct: 80,
};
const always = {
  businessHoursId: null as string | null,
  closedAction: 'HANGUP',
  closedQueueId: null as string | null,
};
const anywhere = {
  queues: 'ALL',
  queueIds: [] as string[],
  agents: 'ALL',
  teamIds: [] as string[],
};
test.use({ locale: 'en-US' });
async function harness(
  page: Page,
  options: {
    readOnly?: boolean;
    lost?: boolean;
    conflict?: boolean;
    ready?: boolean;
    active?: boolean;
    requiredSkills?: boolean;
    teardown?: 'PENDING' | 'CONFIRMED' | 'ACTION_REQUIRED';
    legacyAgentSkill?: boolean;
    busy?: boolean;
    noBackup?: boolean;
    /** an API that can relax the required skills */
    relax?: boolean;
    /** someone else saved the queue first */
    taken?: boolean;
    takenHours?: typeof always;
    transcribes?: boolean;
    /** a deployment where calls can be transferred */
    transfers?: typeof anywhere;
    moreQueues?: string[];
    /** the saved transcription of the queue, with its recording on */
    transcription?: { mode: string; language: string };
  } = {},
) {
  const writes: Record<string, unknown>[] = [];
  const reads: string[] = [];
  let revision = 4;
  let items: { skillId: string; level?: number; minLevel?: number }[] =
    (options.requiredSkills ?? options.ready)
      ? [{ skillId, minLevel: 2 }]
      : options.legacyAgentSkill
        ? [{ skillId: legacySkillId, level: 2 }]
        : [];
  let bindingActive = !!options.active;
  const queue = {
    id: queueId,
    name: 'Voice queue',
    teamId,
    legacy: false,
    voiceConfigVersion: 1,
    configRevision: 3,
    isActive: !!options.active,
    recordingEnabled: !!options.transcription,
    recordingPauseEnabled: false,
    transcription: (options.transcription ?? { mode: 'OFF', language: 'th-TH' }) as
      { mode: string; language: string } | undefined,
    distribution: options.relax
      ? { ...distribution, skillRelaxAfterSec: 0, skillRelaxBy: 1 }
      : distribution,
    hours: always as typeof always | undefined,
    transfers: options.transfers,
  };
  const backup = {
    ...queue,
    id: backupId,
    name: 'Backup queue',
    isActive: true,
    distribution: { ...distribution, maxWaitSec: 30 },
  };
  await page.route('**/api/v1/me/navigation**', (route) =>
    route.fulfill({ json: homeNavigation(['admin'], false) }),
  );
  await page.route('**/api/v1/tenant-voice/**', async (route) => {
    const path = new URL(route.request().url()).pathname.split('/tenant-voice/')[1];
    if (['PUT', 'PATCH'].includes(route.request().method())) {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (options.conflict)
        return route.fulfill({ status: 409, json: { code: 'REVISION_CONFLICT' } });
      if (options.taken && body.expectedRevision === 3) {
        queue.configRevision = 9;
        queue.distribution = { ...distribution, priority: 2 };
        if (options.takenHours) queue.hours = options.takenHours;
        return route.fulfill({ status: 409, json: { code: 'REVISION_CONFLICT' } });
      }
      if (options.busy) return route.fulfill({ status: 409, json: { code: 'CONFIG_BUSY' } });
      revision++;
      if (path === `queues/${queueId}`) {
        if (body.isActive !== undefined) queue.isActive = body.isActive;
        if (body.recordingEnabled !== undefined) queue.recordingEnabled = body.recordingEnabled;
        queue.configRevision = revision;
        if (body.transcription) queue.transcription = body.transcription;
        if (body.recordingPauseEnabled !== undefined)
          queue.recordingPauseEnabled = body.recordingPauseEnabled;
        if (body.recordingEnabled !== undefined) return route.fulfill({ json: queue });
        if (body.distribution) {
          queue.distribution = body.distribution;
          if (options.lost) return route.abort('failed');
          return route.fulfill({ json: queue });
        }
        if (body.transfers) {
          queue.transfers = body.transfers;
          return route.fulfill({ json: queue });
        }
        if (body.hours) {
          queue.hours = body.hours;
          return route.fulfill({ json: queue });
        }
      }
      if (path.endsWith('/binding')) bindingActive = body.isActive;
      items = body.items ?? [];
      if (options.lost) return route.abort('failed');
      return route.fulfill({ json: { configRevision: revision, items } });
    }
    reads.push(path);
    if (path === 'capabilities')
      return route.fulfill({
        json: {
          version: 1,
          canWrite: !options.readOnly,
          configuration: { ready: true, reasons: [] },
          managedRouting: {
            ready: !!options.ready,
            reasons: options.ready ? [] : ['CAPABILITY_NOT_READY'],
          },
          limits: null,
          ...(options.transcribes ? { transcription: { ready: true, reasons: [] } } : {}),
        },
      });
    if (path === 'teams') return route.fulfill({ json: { items: [{ id: teamId, name: 'Team' }] } });
    if (path === 'skills')
      return route.fulfill({
        json: {
          items: [
            { id: skillId, name: 'Thai language', teamId, legacy: false },
            ...(options.legacyAgentSkill
              ? [{ id: legacySkillId, name: 'Legacy general', teamId: null, legacy: true }]
              : []),
          ],
          nextCursor: null,
        },
      });
    if (path === 'queues')
      return route.fulfill({
        json: {
          items: [
            queue,
            ...(options.noBackup ? [] : [backup]),
            ...(options.moreQueues ?? []).map((name, index) => ({
              ...queue,
              id: `${queueId.slice(0, -2)}${index + 10}`,
              name,
              isActive: index > 0,
            })),
          ],
          nextCursor: null,
        },
      });
    if (path === `queues/${queueId}`) return route.fulfill({ json: queue });
    if (path === `queues/${queueId}/runtime`)
      return route.fulfill({
        json: {
          queueId,
          configRevision: revision,
          ready: !!options.ready,
          reasons: options.ready ? [] : ['RUNTIME_HEARTBEAT_STALE'],
          policy: {
            version: 1,
            offerTimeoutSec: 20,
            maxTotalPreanswerSec: 60,
            terminalAction: 'HANGUP',
          },
          terminal: {
            reason: 'PREANSWER_DEADLINE_EXCEEDED',
            occurredAt: '2026-10-24T00:00:00Z',
            teardownState: options.teardown ?? 'PENDING',
          },
          evaluatedAt: '2026-10-24T00:01:00Z',
        },
      });
    if (path === 'people/roster')
      return route.fulfill({
        json: {
          items: [
            {
              id: userId,
              displayName: 'Pending Agent',
              role: 'AGENT',
              teamId,
              configRevision: 4,
              state: 'PENDING_ACTIVATION',
            },
          ],
          nextCursor: null,
        },
      });
    if (path.endsWith('/skills') || path.endsWith('/required-skills'))
      return route.fulfill({ json: { configRevision: revision, items } });
    if (path === 'destinations')
      return route.fulfill({
        json: {
          items: [
            {
              id: destinationId,
              destination: '1000',
              queueId,
              entryMode: 'DIRECT_QUEUE',
              isActive: bindingActive,
              configRevision: revision,
              voiceConfigVersion: 1,
            },
          ],
          nextCursor: null,
        },
      });
    if (path === 'eligibility')
      return route.fulfill({
        json: {
          queueId,
          configRevision: revision,
          evaluatedAt: '2026-10-22T00:00:00Z',
          candidates: [
            {
              userId,
              displayName: 'Pending Agent',
              eligible: false,
              available: false,
              reasons: ['INACTIVE_AGENT'],
            },
          ],
          warnings: ['NO_ELIGIBLE_AVAILABLE_AGENT'],
        },
      });
    if (path.startsWith('commands/'))
      return route.fulfill({
        json: { state: 'SUCCEEDED', result: { configRevision: revision, items } },
      });
    return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
  });
  return { writes, reads };
}
async function select(page: Page, label: string, option: string) {
  await page
    .getByRole('button', { name: new RegExp(`${label}$`) })
    .and(page.locator('[aria-haspopup="listbox"]'))
    .click();
  await page.getByRole('option', { name: option, exact: true }).click();
}
test('pending Agent skills use configRevision and recover the command after a lost response/reload', async ({
  page,
}) => {
  const data = await harness(page, { lost: true });
  await page.goto('/?view=tenant-people&section=agent-skills&tenant=demo');
  await select(page, 'Agent', 'Pending Agent');
  await expect(page.getByText(/Skills can be prepared before activation/)).toBeVisible();
  await select(page, 'Thai language', 'Level 3');
  await page
    .getByRole('textbox', { name: 'Reason (1–500 characters)' })
    .fill('Prepare pending Agent');
  await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Check original command', exact: true }),
  ).toBeVisible();
  expect(data.writes[0]).toMatchObject({ expectedRevision: 4, items: [{ skillId, level: 3 }] });
  await page.reload();
  await page.getByRole('button', { name: 'Check original command', exact: true }).click();
  await expect(
    page.getByText('Saved and read back from the server', { exact: true }),
  ).toBeVisible();
  expect(data.writes).toHaveLength(1);
  expect(
    data.reads.filter((path) => path === `people/users/${userId}/skills`).length,
  ).toBeGreaterThan(1);
  expect(data.reads).not.toContain('people/users');
  await expect(page.getByRole('region', { name: 'Queue eligibility' })).toContainText(
    'Voice queue',
  );
});
test('#977 legacy Agent skills are not sent along with v1 skills on save', async ({ page }) => {
  const data = await harness(page, { legacyAgentSkill: true });
  await page.goto('/?view=tenant-people&section=agent-skills&tenant=demo');
  await select(page, 'Agent', 'Pending Agent');
  await expect(page.getByRole('button', { name: /Legacy general/ })).toHaveCount(0);
  await select(page, 'Thai language', 'Level 3');
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Add managed skill');
  await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
  await expect(
    page.getByText('Saved and read back from the server', { exact: true }),
  ).toBeVisible();
  expect(data.writes[0]).toMatchObject({ items: [{ skillId, level: 3 }] });
  expect((data.writes[0] as { items: unknown[] }).items).toHaveLength(1);
});
test('a Supervisor reads the roster without calling sensitive people APIs or showing save', async ({
  page,
}) => {
  const data = await harness(page, { readOnly: true });
  await page.goto('/?view=voice-routing&section=agent-skills&tenant=demo');
  await select(page, 'Agent', 'Pending Agent');
  await expect(page.getByText('Read only for Supervisor', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save configuration', exact: true })).toHaveCount(
    0,
  );
  expect(data.reads.some((path) => path === 'people/users' || path === 'extension-pool')).toBe(
    false,
  );
  expect(data.writes).toEqual([]);
});
test('queue requirements show an eligibility warning and a conflict must reload', async ({
  page,
}) => {
  const data = await harness(page, { conflict: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(
    page.getByText('No eligible available Agent. Valid configuration can still be saved.', {
      exact: true,
    }),
  ).toBeVisible();
  await select(page, 'Thai language', 'Level 2');
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Queue requirements');
  await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Configuration changed');
  await expect(
    page.getByRole('button', { name: 'Save configuration', exact: true }),
  ).toBeDisabled();
  expect(data.writes[0]).toMatchObject({ expectedRevision: 4, items: [{ skillId, minLevel: 2 }] });
});
test('destination binding saves inactive and reads the result back', async ({ page }) => {
  const data = await harness(page);
  await page.goto('/?view=voice-routing&section=destinations&tenant=demo');
  await select(page, 'Reserved destination', '1000');
  await expect(
    page.getByText('Managed routing is not ready for activation', {
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Reason (1–500 characters)' })
    .fill('Prepare destination');
  await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
  await expect(
    page.getByText('Saved and read back from the server', { exact: true }),
  ).toBeVisible();
  expect(data.writes[0]).toMatchObject({ queueId, isActive: false, expectedRevision: 4 });
  expect(data.reads.filter((path) => path === 'destinations').length).toBeGreaterThan(1);
});
for (const code of ['RESOURCE_POLICY_NOT_READY', 'CAPABILITY_NOT_READY', 'FAILED'])
  test(`mutation 503 ${code}: a definitive rejection clears pending but an unknown one must recover the original command`, async ({
    page,
  }) => {
    const data = await harness(page);
    let ready = false;
    const rejected: Record<string, unknown>[] = [];
    await page.route(
      `**/api/v1/tenant-voice/destinations/${destinationId}/binding`,
      async (route) => {
        if (ready) return route.fallback();
        rejected.push(route.request().postDataJSON());
        return route.fulfill({ status: 503, json: { code } });
      },
    );
    await page.goto('/?view=voice-routing&section=destinations&tenant=demo');
    await select(page, 'Reserved destination', '1000');
    await page
      .getByRole('textbox', { name: 'Reason (1–500 characters)' })
      .fill('Prepare destination');
    await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    const stored = () =>
      page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) => key.startsWith('dc:voice-config:')),
      );
    if (code === 'FAILED') {
      expect(await stored()).toHaveLength(1);
      await page.reload();
      await expect(
        page.getByRole('button', { name: 'Check original command', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Save configuration', exact: true }),
      ).toBeDisabled();
      expect(data.writes).toHaveLength(0);
      return;
    }
    expect(await stored()).toEqual([]);
    await expect(
      page.getByRole('button', { name: 'Check original command', exact: true }),
    ).toHaveCount(0);
    ready = true;
    await page.reload();
    await select(page, 'Reserved destination', '1000');
    await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Policy ready');
    await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
    await expect(
      page.getByText('Saved and read back from the server', { exact: true }),
    ).toBeVisible();
    expect(data.writes).toHaveLength(1);
    expect(data.writes[0].commandId).not.toBe(rejected[0].commandId);
    expect(data.writes[0].expectedRevision).toBe(rejected[0].expectedRevision);
    expect(data.reads.some((path) => path.startsWith('commands/'))).toBe(false);
    expect(await stored()).toEqual([]);
  });
test.describe('Thai B4', () => {
  test.use({ locale: 'th-TH' });
  test('destinations show loading/error and retry in Thai', async ({ page }) => {
    await harness(page);
    let fail = true;
    await page.route('**/api/v1/tenant-voice/destinations?**', async (route) => {
      if (fail) return route.fulfill({ status: 503, json: { code: 'CAPABILITY_NOT_READY' } });
      return route.fallback();
    });
    await page.goto('/?view=voice-routing&section=destinations&tenant=demo');
    await expect(page.getByRole('alert')).toContainText(
      th('voiceRouting:errors.CAPABILITY_NOT_READY'),
    );
    fail = false;
    await page.getByRole('button', { name: th('voiceRouting:retry'), exact: true }).click();
    await select(page, th('voiceRouting:config.destination'), '1000');
    await expect(
      page.getByRole('heading', { name: th('voiceRouting:config.destinations'), exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(th('voiceRouting:activation.blocked'), {
        exact: true,
      }),
    ).toBeVisible();
  });
});

test('B5 enabling a queue with a warning reads the real status and the terminal reason from the server', async ({
  page,
}) => {
  const data = await harness(page, { ready: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(page.getByText(/are set per queue, in the queue's Distribution tab/)).toBeVisible();
  await expect(page.getByText(/Total pre-answer time expired/)).toBeVisible();
  await expect(
    page.getByText('Waiting for confirmation that caller and Agent legs have ended'),
  ).toBeVisible();
  await expect(page.getByText(/No eligible available Agent\./)).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Reason (1–500 characters)' })
    .fill('Enable managed queue');
  await page.getByRole('button', { name: 'Activate queue', exact: true }).click();
  await expect(
    page.getByText('Saved and read back from the server', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Deactivate queue', exact: true })).toBeVisible();
  expect(data.writes[0]).toMatchObject({
    expectedRevision: 3,
    isActive: true,
    reasonCode: 'ADMIN_CONFIGURATION',
  });
  expect(data.writes[0].commandId).toMatch(/^[0-9a-f-]{36}$/);
  expect(data.reads.filter((path) => path === `queues/${queueId}`).length).toBeGreaterThan(1);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Deactivate queue', exact: true })).toBeVisible();
});

test('B5 readiness closes the gate for enabling a queue and binding but the queue can still be disabled', async ({
  page,
}) => {
  const data = await harness(page, { active: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Stop route');
  await page.getByRole('button', { name: 'Deactivate queue', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Activate queue', exact: true })).toBeDisabled();
  expect(data.writes[0]).toMatchObject({ isActive: false });
  await page.goto('/?view=voice-routing&section=destinations&tenant=demo');
  await select(page, 'Reserved destination', '1000');
  await select(page, 'Binding status', 'Inactive');
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Stop destination');
  await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
  await expect(
    page.getByText('Saved and read back from the server', { exact: true }),
  ).toBeVisible();
  expect(data.writes[1]).toMatchObject({ isActive: false, queueId });
});

test('B5 enable a binding with a boolean and readback', async ({ page }) => {
  const data = await harness(page, { ready: true, active: true });
  await page.goto('/?view=voice-routing&section=destinations&tenant=demo');
  await select(page, 'Reserved destination', '1000');
  await select(page, 'Binding status', 'Inactive');
  await select(page, 'Binding status', 'Active');
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Enable destination');
  await page.getByRole('button', { name: 'Save configuration', exact: true }).click();
  await expect(
    page.getByText('Saved and read back from the server', { exact: true }),
  ).toBeVisible();
  expect(data.writes[0]).toMatchObject({ isActive: true, queueId, expectedRevision: 4 });
});

for (const failure of ['conflict', 'lost'] as const) {
  test(`B5 activation ${failure} is not resent and recovers/loads the new revision`, async ({
    page,
  }) => {
    const data = await harness(page, { ready: true, [failure]: true });
    await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
    await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Enable queue');
    await page.getByRole('button', { name: 'Activate queue', exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Activate queue', exact: true })).toBeDisabled();
    if (failure === 'lost') {
      await page.reload();
      await page.getByRole('button', { name: 'Check original command', exact: true }).click();
      await expect(
        page.getByText('Saved and read back from the server', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Deactivate queue', exact: true }),
      ).toBeVisible();
      expect(data.reads.some((path) => path.startsWith('commands/'))).toBe(true);
    } else {
      await page
        .getByRole('region', { name: 'Queue required skills', exact: true })
        .getByRole('button', { name: 'Retry', exact: true })
        .click();
      await expect(page.getByRole('button', { name: 'Activate queue', exact: true })).toBeEnabled();
    }
    expect(data.writes).toHaveLength(1);
  });
}

test('B5 a Supervisor can read runtime but has no activation controls', async ({ page }) => {
  const data = await harness(page, { ready: true, readOnly: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(page.getByText(/Total pre-answer time expired/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Activate|Deactivate) queue$/ })).toHaveCount(0);
  expect(data.writes).toEqual([]);
});

test('B5 the readiness gate uses the server capability even when skills exist', async ({
  page,
}) => {
  const data = await harness(page, { requiredSkills: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Enable route');
  await expect(page.getByRole('button', { name: 'Activate queue', exact: true })).toBeDisabled();
  await page.goto('/?view=voice-routing&section=destinations&tenant=demo');
  await select(page, 'Reserved destination', '1000');
  await page
    .getByRole('button', { name: /Binding status$/ })
    .and(page.locator('[aria-haspopup="listbox"]'))
    .click();
  await expect(page.getByRole('option', { name: 'Active', exact: true })).toHaveCount(0);
  expect(data.writes).toEqual([]);
});

test('B5 runtime ready but no required skills still cannot enable the queue', async ({ page }) => {
  const data = await harness(page, { ready: true, requiredSkills: false });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Enable route');
  await expect(
    page.getByText('Save at least one required skill before activating this queue.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Activate queue', exact: true })).toBeDisabled();
  expect(data.writes).toEqual([]);
});

test('B5 an unreadable runtime does not show a terminal reason the browser guessed', async ({
  page,
}) => {
  await harness(page, { ready: true });
  await page.route('**/api/v1/tenant-voice/queues/*/runtime', (route) =>
    route.fulfill({ status: 503, json: { code: 'CAPABILITY_NOT_READY' } }),
  );
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(
    page.getByText('Runtime status is unavailable. Retry to read the server status.'),
  ).toBeVisible();
  await expect(page.getByText(/Total pre-answer time expired/)).toHaveCount(0);
});

test('B5 an uncertain teardown result does not claim the hangup was confirmed', async ({
  page,
}) => {
  await harness(page, { ready: true, teardown: 'ACTION_REQUIRED' });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(
    page.getByText('Teardown outcome is unknown. An operator must reconcile it before retrying.'),
  ).toBeVisible();
  await expect(page.getByText('Caller and Agent leg teardown is confirmed')).toHaveCount(0);
});

test.describe('Thai B5', () => {
  test.use({ locale: 'th-TH' });
  test('enabling a queue with a fixed policy and reasons from the server in Thai', async ({
    page,
  }) => {
    const data = await harness(page, { ready: true });
    await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
    await expect(
      page.getByText(new RegExp(escapeRegExp(th('voiceRouting:activation.fixedPolicy')))),
    ).toBeVisible();
    await expect(
      page.getByText(
        new RegExp(
          `${escapeRegExp(th('voiceRouting:activation.terminal'))}: ${escapeRegExp(th('voiceRouting:activation.terminalReasons.PREANSWER_DEADLINE_EXCEEDED'))}`,
        ),
      ),
    ).toBeVisible();
    await page
      .getByRole('textbox', { name: th('voiceRouting:config.reason') })
      .fill('Open the call route');
    await page
      .getByRole('button', { name: th('voiceRouting:activation.activateQueue'), exact: true })
      .click();
    await expect(
      page.getByRole('button', {
        name: th('voiceRouting:activation.deactivateQueue'),
        exact: true,
      }),
    ).toBeVisible();
    expect(data.writes[0]).toMatchObject({ isActive: true, reason: 'Open the call route' });
  });
});

async function openDistribution(page: Page) {
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('tab', { name: 'Distribution', exact: true }).click();
  return page.getByRole('region', { name: 'Distribution and waiting' });
}

test('AM2.1 an Admin sets how a queue offers calls and what follows the wait', async ({ page }) => {
  const data = await harness(page, { ready: true, active: true });
  const panel = await openDistribution(page);
  const save = panel.getByRole('button', { name: 'Save distribution', exact: true });
  await expect(panel.getByLabel('Longest wait (seconds)')).toHaveValue('60');
  // only the selected tab is drawn, and nothing has changed yet
  await expect(page.getByRole('region', { name: 'Queue required skills' })).toBeHidden();
  await expect(save).toBeDisabled();

  await panel.getByLabel('Time for each Agent to answer (seconds)').fill('61');
  await save.click();
  await expect(panel.getByText('Enter a number from 10 to 60')).toBeVisible();
  await expect(panel.getByText('Enter a reason of 1–500 characters')).toBeVisible();
  await expect(panel.getByLabel('Time for each Agent to answer (seconds)')).toBeFocused();
  await panel.getByLabel('Time for each Agent to answer (seconds)').fill('50');
  await panel.getByLabel('Longest wait (seconds)').fill('45');
  await expect(
    panel.getByText('Must not be shorter than the time for each Agent to answer'),
  ).toBeVisible();
  expect(data.writes).toEqual([]);

  await panel.getByLabel('Time for each Agent to answer (seconds)').fill('15');
  await select(page, 'Who is offered a call first', 'In turn');
  await select(page, 'When the wait ends', 'Move to a backup queue');
  await select(page, 'Backup queue', 'Backup queue');
  await expect(panel.getByText(/up to 30 more seconds/)).toBeVisible();
  await panel.getByLabel('Reason (1–500 characters)').fill('Answer faster');

  // a draft survives a look at the other tab
  await page.getByRole('tab', { name: 'General', exact: true }).click();
  const general = page.getByRole('region', { name: 'Queue required skills' });
  await general.getByRole('textbox', { name: 'Reason (1–500 characters)' }).fill('Keep me');
  await page.getByRole('tab', { name: 'Distribution', exact: true }).click();
  await save.click();
  await expect(page.getByText('Distribution saved.', { exact: false })).toBeVisible();
  await expect(page.getByText('Distribution saved.', { exact: false })).toBeFocused();
  expect(data.writes).toHaveLength(1);
  expect(data.writes[0]).toMatchObject({
    expectedRevision: 3,
    reason: 'Answer faster',
    distribution: {
      ...distribution,
      offerTimeoutSec: 15,
      maxWaitSec: 45,
      limitAction: 'OVERFLOW_QUEUE',
      overflowQueueId: backupId,
      routingStrategy: 'ROUND_ROBIN',
    },
  });
  await expect(save).toBeDisabled();
  // the general tab keeps its draft and follows the new revision, so its own save is not stale
  await page.getByRole('tab', { name: 'General', exact: true }).click();
  await expect(general.getByRole('textbox', { name: 'Reason (1–500 characters)' })).toHaveValue(
    'Keep me',
  );
  await page.getByRole('button', { name: 'Deactivate queue', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Activate queue', exact: true })).toBeVisible();
  expect(data.writes[1]).toMatchObject({ expectedRevision: 5 });
});

test('AM2.6 an Admin relaxes the required skills after a wait; an older API has no such fields', async ({
  page,
}) => {
  const data = await harness(page, { ready: true, relax: true });
  const panel = await openDistribution(page);
  const after = panel.getByLabel('Accept lower levels after waiting (seconds)');
  const by = panel.getByLabel('How many levels lower');
  await expect(after).toHaveValue('0');
  await expect(by).toBeDisabled();
  await after.fill('60');
  await by.fill('2');
  await panel.getByLabel('Reason (1–500 characters)').fill('Shorter waits');
  await panel.getByRole('button', { name: 'Save distribution', exact: true }).click();
  await expect(panel.getByText('Must be less than the longest wait', { exact: false })).toHaveCount(
    2,
  );
  expect(data.writes).toEqual([]);
  await after.fill('30');
  await panel.getByRole('button', { name: 'Save distribution', exact: true }).click();
  await expect(page.getByText('Distribution saved.', { exact: false })).toBeVisible();
  expect(data.writes[0]).toMatchObject({
    distribution: { ...distribution, skillRelaxAfterSec: 30, skillRelaxBy: 2 },
  });

  await page.unrouteAll();
  const older = await harness(page, { ready: true });
  await openDistribution(page);
  await expect(after).toHaveCount(0);
  await panel.getByLabel('Queue priority').fill('5');
  await panel.getByLabel('Reason (1–500 characters)').fill('Urgent queue');
  await panel.getByRole('button', { name: 'Save distribution', exact: true }).click();
  await expect(page.getByText('Distribution saved.', { exact: false })).toBeVisible();
  expect(older.writes[0]!.distribution).toEqual({ ...distribution, priority: 5 });
});

test('AM2.1 a save with an unknown outcome is checked, also after a reload', async ({ page }) => {
  const data = await harness(page, { ready: true, lost: true });
  const panel = await openDistribution(page);
  await panel.getByLabel('Queue priority').fill('5');
  await panel.getByLabel('Reason (1–500 characters)').fill('Urgent queue');
  await panel.getByRole('button', { name: 'Save distribution', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('not sure whether the last save');
  await openDistribution(page);
  await expect(panel.getByRole('alert')).toContainText('not sure whether the last save');
  await expect(panel.getByLabel('Queue priority')).toBeDisabled();
  await panel.getByRole('button', { name: 'Check the save', exact: true }).click();
  await expect(page.getByText('Distribution saved.', { exact: false })).toBeVisible();
  await expect(panel.getByLabel('Queue priority')).toHaveValue('5');
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(data.writes).toHaveLength(1);
  expect(data.reads).toContain(`commands/${data.writes[0]!.commandId}`);
});

test('AM2.1 a save that never arrived opens the form again with the draft', async ({ page }) => {
  await harness(page, { ready: true, lost: true });
  await page.route('**/api/v1/tenant-voice/commands/*', (route) =>
    route.fulfill({ status: 404, json: { code: 'RESOURCE_NOT_FOUND' } }),
  );
  const panel = await openDistribution(page);
  await panel.getByLabel('Queue priority').fill('5');
  await panel.getByLabel('Reason (1–500 characters)').fill('Urgent queue');
  await panel.getByRole('button', { name: 'Save distribution', exact: true }).click();
  await panel.getByRole('button', { name: 'Check the save', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('did not go through');
  await expect(panel.getByLabel('Queue priority')).toHaveValue('5');
  await expect(panel.getByRole('button', { name: 'Save distribution' })).toBeEnabled();
});

test('AM2.1 after a conflict the latest values load without losing the draft', async ({ page }) => {
  const data = await harness(page, { ready: true, taken: true });
  const panel = await openDistribution(page);
  const save = panel.getByRole('button', { name: 'Save distribution', exact: true });
  await panel.getByLabel('Queue priority').fill('5');
  await panel.getByLabel('Reason (1–500 characters)').fill('Urgent queue');
  await save.click();
  await expect(panel.getByRole('alert')).toContainText('what you typed is kept');
  await expect(save).toBeDisabled();
  await panel.getByRole('button', { name: 'Load the latest values', exact: true }).click();
  await expect(panel.getByText(/still hold what you typed/)).toBeVisible();
  await expect(panel.getByLabel('Queue priority')).toHaveValue('5');
  await save.click();
  await expect(page.getByText('Distribution saved.', { exact: false })).toBeVisible();
  expect(data.writes[1]).toMatchObject({ expectedRevision: 9, distribution: { priority: 5 } });
});

test('AM2.1 without another queue the backup queue cannot be chosen', async ({ page }) => {
  await harness(page, { ready: true, noBackup: true });
  const panel = await openDistribution(page);
  await expect(panel.getByText('Create another voice queue first', { exact: false })).toBeVisible();
  await panel.getByRole('button', { name: /When the wait ends$/ }).click();
  await expect(page.getByRole('option', { name: 'Move to a backup queue' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

test('AM2.1 a busy queue keeps the draft; a Supervisor only reads', async ({ page }) => {
  await harness(page, { ready: true, busy: true });
  const panel = await openDistribution(page);
  await panel.getByLabel('Queue priority').fill('5');
  await panel.getByLabel('Reason (1–500 characters)').fill('Urgent queue');
  await panel.getByRole('button', { name: 'Save distribution', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('has a call in progress');
  await expect(panel.getByLabel('Queue priority')).toHaveValue('5');

  await page.unrouteAll();
  await harness(page, { ready: true, readOnly: true });
  await openDistribution(page);
  await expect(panel.getByText(/Read only\. Only an Admin/)).toBeVisible();
  await expect(
    panel.getByRole('definition').filter({ hasText: 'Longest available' }),
  ).toBeVisible();
  await expect(panel.getByRole('textbox')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Save distribution' })).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------------
// AM2.2 after work

const assistedId = '11111111-1111-4111-8111-111111111111';
const followUpId = '22222222-2222-4222-8222-222222222222';
const setId = '33333333-3333-4333-8333-333333333333';

/** Answers the dispositions API for the queue of `harness` */
async function dispositions(
  page: Page,
  options: {
    readOnly?: boolean;
    taken?: boolean;
    off?: boolean;
    saved?: boolean;
    /** reads that fail once something was written */
    failReads?: number;
  } = {},
) {
  const writes: Record<string, unknown>[] = [];
  let binding: Record<string, unknown> = {
    queueId,
    queueName: 'Voice queue',
    setId: null,
    required: true,
    defaultDispositionId: options.saved ? assistedId : null,
    wrapupLimitSec: options.saved ? 90 : null,
    noteTemplate: options.saved ? 'Reason:\nResult:' : null,
    updatedAt: options.saved ? '2026-12-15T01:00:00.000Z' : null,
  };
  const item = (id: string, code: string, nameEn: string) => ({
    id,
    code,
    nameTh: nameEn,
    nameEn,
    category: null,
    outcomeKind: code,
    enabled: true,
    updatedAt: '2026-12-15T00:00:00.000Z',
  });
  await page.route('**/api/v1/dispositions**', async (route) => {
    if (options.off) return route.fulfill({ status: 404, json: { message: 'Not Found' } });
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (options.taken && writes.length === 1) {
        binding = {
          ...binding,
          noteTemplate: 'Someone else',
          updatedAt: '2026-12-15T02:00:00.000Z',
        };
        return route.fulfill({ status: 409, json: { code: 'STALE' } });
      }
      const { expectedUpdatedAt: omitted, ...values } = body;
      binding = { ...binding, ...values, updatedAt: '2026-12-15T03:00:00.000Z' };
      return route.fulfill({ json: binding });
    }
    if (writes.length && options.failReads) {
      options.failReads -= 1;
      return route.fulfill({ status: 500, json: {} });
    }
    return route.fulfill({
      json: {
        canEdit: !options.readOnly,
        limits: { dispositions: 200, sets: 50, itemsPerSet: 50 },
        dispositions: [
          item(assistedId, 'CUSTOMER_ASSISTED', 'Customer assisted'),
          item(followUpId, 'FOLLOW_UP_REQUIRED', 'Follow-up required'),
        ],
        sets: [
          {
            id: setId,
            name: 'Default',
            isDefault: true,
            items: [assistedId, followUpId],
            updatedAt: '2026-12-15T00:00:00.000Z',
            queues: [],
          },
        ],
        queues: [binding],
      },
    });
  });
  return writes;
}

async function openAfterWork(page: Page) {
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('tab', { name: 'After work', exact: true }).click();
  return page.getByRole('region', { name: 'After work', exact: true });
}

test('AM2.2 an Admin sets a time limit, its default and a note template', async ({ page }) => {
  await harness(page, { ready: true, active: true });
  const writes = await dispositions(page);
  const panel = await openAfterWork(page);
  const save = panel.getByRole('button', { name: 'Save after-work settings', exact: true });
  await expect(save).toBeDisabled();
  await panel.getByText('Close work when the time is up', { exact: true }).click();
  await panel.getByLabel('Time to record (seconds)').fill('5');
  await panel.getByLabel('Note template').fill('Reason:\nResult:');
  await save.click();
  expect(writes).toHaveLength(0);
  await expect(panel.getByText('Choose a default from the set of this queue')).toBeVisible();
  await panel.getByLabel('Time to record (seconds)').fill('90');
  await select(page, 'Default disposition', 'Customer assisted');
  await save.click();
  await expect(panel.getByText(/^Saved\. The time limit applies/)).toBeFocused();
  expect(writes).toEqual([
    {
      expectedUpdatedAt: null,
      setId: null,
      required: true,
      defaultDispositionId: assistedId,
      wrapupLimitSec: 90,
      noteTemplate: 'Reason:\nResult:',
    },
  ]);
  await expect(save).toBeDisabled();
  // without a limit a required choice needs no default
  await panel.getByText('Close work when the time is up', { exact: true }).click();
  await expect(panel.getByRole('button', { name: /Default disposition$/ })).toHaveCount(0);
  await save.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toMatchObject({
    expectedUpdatedAt: '2026-12-15T03:00:00.000Z',
    defaultDispositionId: null,
    wrapupLimitSec: null,
  });
});

test('AM2.2 a failed read after a save leaves nothing to save again', async ({ page }) => {
  await harness(page, { ready: true });
  const writes = await dispositions(page, { saved: true, failReads: 1 });
  const panel = await openAfterWork(page);
  const save = panel.getByRole('button', { name: 'Save after-work settings', exact: true });
  await panel.getByLabel('Time to record (seconds)').fill('120');
  await save.click();
  await expect(panel.getByText(/^Saved\. The time limit applies/)).toBeVisible();
  await expect(save).toBeDisabled();
  expect(writes).toHaveLength(1);
});

test('AM2.2 someone else saved first: the latest values load and the draft stays', async ({
  page,
}) => {
  await harness(page, { ready: true });
  const writes = await dispositions(page, { taken: true, saved: true, failReads: 1 });
  const panel = await openAfterWork(page);
  const save = panel.getByRole('button', { name: 'Save after-work settings', exact: true });
  await panel.getByLabel('Time to record (seconds)').fill('120');
  await save.click();
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(save).toBeDisabled();
  const latest = panel.getByRole('button', { name: 'Load the latest values', exact: true });
  await latest.click();
  await expect(panel.getByText('The after-work settings could not be loaded')).toBeVisible();
  await latest.click();
  await expect(panel.getByRole('heading', { name: 'After work' })).toBeFocused();
  await expect(panel.getByText(/still hold what you typed/)).toBeVisible();
  await expect(panel.getByLabel('Time to record (seconds)')).toHaveValue('120');
  await save.click();
  await expect(panel.getByText(/^Saved\. The time limit applies/)).toBeVisible();
  expect(writes[1]).toMatchObject({
    expectedUpdatedAt: '2026-12-15T02:00:00.000Z',
    wrapupLimitSec: 120,
  });
});

test('AM2.2 a Supervisor reads the values; a deployment without dispositions has no tab', async ({
  page,
}) => {
  await harness(page, { ready: true, readOnly: true });
  await dispositions(page, { readOnly: true, saved: true });
  const panel = await openAfterWork(page);
  await expect(panel.getByText('90 seconds')).toBeVisible();
  await expect(panel.getByText('Reason:')).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(0);
  await page.unroute('**/api/v1/dispositions**');
  await dispositions(page, { off: true });
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Distribution', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'After work', exact: true })).toHaveCount(0);
});

// AM2.3 hours of a queue

const officeId = '44444444-4444-4444-8444-444444444444';

async function businessHours(
  page: Page,
  options: { off?: boolean; weekly?: unknown[]; fail?: boolean; officeStatus?: string } = {},
) {
  let reads = 0;
  const schedule = (id: string, name: string, status: string) => ({
    id,
    name,
    timezone: 'Asia/Bangkok',
    weekly: options.weekly ?? [{ day: 1, open: '09:00', close: '18:00' }],
    status,
    closureSetId: null,
    updatedAt: '2026-12-15T00:00:00.000Z',
    usedBy: [],
    open: false,
    changesAt: null,
  });
  await page.route('**/api/v1/business-hours**', (route) => {
    reads += 1;
    if (options.fail) return route.fulfill({ status: 500, json: {} });
    return options.off
      ? route.fulfill({ status: 404, json: { message: 'Not Found' } })
      : route.fulfill({
          json: {
            canEdit: true,
            defaultTimezone: 'Asia/Bangkok',
            limits: { schedules: 50, closureSets: 50, closuresPerSet: 100, windowsPerSchedule: 50 },
            schedules: [
              schedule(officeId, 'Office', options.officeStatus ?? 'ACTIVE'),
              schedule('55555555-5555-4555-8555-555555555555', 'Unfinished', 'DRAFT'),
            ],
            closureSets: [],
          },
        });
  });
  return { reads: () => reads };
}

async function openHours(page: Page) {
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('tab', { name: 'Hours', exact: true }).click();
  return page.getByRole('region', { name: 'Queue hours', exact: true });
}

test('AM2.3 an Admin puts a queue on a schedule and sends closed calls to another queue', async ({
  page,
}) => {
  const data = await harness(page, { ready: true, active: true });
  await businessHours(page);
  const panel = await openHours(page);
  const save = panel.getByRole('button', { name: 'Save queue hours', exact: true });
  await expect(save).toBeDisabled();
  await expect(panel.getByText('Calls that arrive outside the hours')).toHaveCount(0);
  await panel.getByRole('button', { name: /Takes calls$/ }).click();
  await expect(page.getByRole('option', { name: 'Unfinished' })).toHaveCount(0);
  await page.getByRole('option', { name: 'Office', exact: true }).click();
  await expect(panel.getByText(/09:00–18:00/)).toBeVisible();
  await select(page, 'Calls outside the hours', 'Send to another queue');
  await save.click();
  await expect(panel.getByText('Enter a reason of 1–500 characters')).toBeVisible();
  await expect(panel.getByRole('button', { name: /Send to queue$/ })).toBeFocused();
  expect(data.writes).toEqual([]);
  await select(page, 'Send to queue', 'Backup queue');
  await panel.getByLabel('Reason (1–500 characters)').fill('Night shift');
  await save.click();
  await expect(page.getByText('Queue hours saved.', { exact: false })).toBeFocused();
  expect(data.writes).toHaveLength(1);
  expect(data.writes[0]).toMatchObject({
    expectedRevision: 3,
    reason: 'Night shift',
    hours: { businessHoursId: officeId, closedAction: 'OVERFLOW_QUEUE', closedQueueId: backupId },
  });
  expect(data.writes[0]).not.toHaveProperty('distribution');
  await expect(save).toBeDisabled();
  // back to always open: nothing about closed hours is left behind
  await select(page, 'Takes calls', 'At any time');
  await panel.getByLabel('Reason (1–500 characters)').fill('Open again');
  await save.click();
  await expect.poll(() => data.writes.length).toBe(2);
  expect(data.writes[1]).toMatchObject({ expectedRevision: 5, hours: always });
});

async function openTransfers(page: Page) {
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('tab', { name: 'Transfers', exact: true }).click();
  return page.getByRole('region', { name: 'Transfers from the queue', exact: true });
}
const evidence = process.env.DT6_EVIDENCE_DIR;
const shoot = async (page: Page, name: string) => {
  if (evidence) await page.screenshot({ path: `${evidence}/${name}.png`, fullPage: true });
};

test('T6 an Admin chooses the queues and teams a queue may transfer to', async ({ page }) => {
  const data = await harness(page, { ready: true, transfers: anywhere });
  const panel = await openTransfers(page);
  const save = panel.getByRole('button', { name: 'Save transfers', exact: true });
  await expect(save).toBeDisabled();
  await shoot(page, 'all-en');
  await select(page, 'Queues to transfer to', 'Selected queues only');
  await select(page, 'Teams whose Agents can be called', 'No transfer to Agents');
  await save.click();
  await expect(panel.getByText(/Select at least one queue/)).toBeVisible();
  await expect(panel.getByRole('checkbox', { name: 'Backup queue' })).toBeFocused();
  await shoot(page, 'empty-en');
  await expectNoSeriousA11yViolations(page);
  expect(data.writes).toEqual([]);
  await panel.getByText('Backup queue', { exact: true }).click();
  await expect(panel.getByText(/^1 queue selected/)).toBeVisible();
  // the queue itself is no target
  await expect(panel.getByRole('checkbox')).toHaveCount(1);
  await panel.getByLabel('Reason (1–500 characters)').fill('Billing only');
  await save.click();
  await expect(page.getByText('Transfers saved.', { exact: false })).toBeFocused();
  expect(data.writes).toHaveLength(1);
  expect(data.writes[0]).toMatchObject({
    expectedRevision: 3,
    transfers: { queues: 'LISTED', queueIds: [backupId], agents: 'NONE', teamIds: [] },
  });
  expect(data.writes[0]).not.toHaveProperty('hours');
  // a way that is closed leaves no list behind
  await select(page, 'Queues to transfer to', 'No transfer to queues');
  await expect(panel.getByText(/cannot transfer calls of this queue at all/)).toBeVisible();
  await panel.getByLabel('Reason (1–500 characters)').fill('Closed');
  await save.click();
  await expect.poll(() => data.writes.length).toBe(2);
  expect(data.writes[1]).toMatchObject({
    transfers: { queues: 'NONE', queueIds: [], agents: 'NONE', teamIds: [] },
  });
});

test('T6 a long list can be searched, and a saved queue that is not listed stays', async ({
  page,
}) => {
  const hidden = '99999999-9999-4999-8999-999999999999';
  const names = Array.from({ length: 12 }, (_, index) => `Support line ${index + 1}`);
  const data = await harness(page, {
    ready: true,
    moreQueues: names,
    transfers: { ...anywhere, queues: 'LISTED', queueIds: [hidden] },
  });
  const panel = await openTransfers(page);
  const gone = panel.getByRole('checkbox', { name: /not in the list/ });
  await expect(gone).toBeChecked();
  // what is saved is at the top, and stays there until it is saved without it
  await expect(panel.getByRole('checkbox').first()).toBeChecked();
  await gone.focus();
  await page.keyboard.press('Space');
  await expect(gone).not.toBeChecked();
  await expect(gone).toBeFocused();
  await page.keyboard.press('Space');
  await panel.getByRole('searchbox', { name: 'Search queues' }).fill('line 12');
  await expect(panel.getByRole('checkbox')).toHaveCount(1);
  await panel.getByText('Support line 12', { exact: true }).click();
  await panel.getByRole('searchbox', { name: 'Search queues' }).fill('nothing');
  await expect(panel.getByText('No name matches')).toBeVisible();
  await panel.getByRole('searchbox', { name: 'Search queues' }).fill('');
  await shoot(page, 'long-en');
  await panel.getByLabel('Reason (1–500 characters)').fill('More');
  await panel.getByRole('button', { name: 'Save transfers', exact: true }).click();
  await expect.poll(() => data.writes.length).toBe(1);
  expect((data.writes[0]!.transfers as typeof anywhere).queueIds).toHaveLength(2);
  expect((data.writes[0]!.transfers as typeof anywhere).queueIds).toContain(hidden);
});

test('T6 long names keep their rows, and an empty box looks empty in forced colors', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await harness(page, {
    ready: true,
    moreQueues: Array.from(
      { length: 12 },
      (_, index) => `${'Support for a long name '.repeat(5)}${index}`,
    ),
    transfers: { ...anywhere, queues: 'LISTED', queueIds: [backupId] },
  });
  await page.setViewportSize({ width: 640, height: 900 });
  const panel = await openTransfers(page);
  const rows = await panel
    .locator('.vr-choice-list > *')
    .evaluateAll((items) =>
      items.map((item) => [
        item.clientHeight,
        item.lastElementChild!.getBoundingClientRect().height,
      ]),
    );
  expect(rows.length).toBe(13);
  for (const [row, name] of rows) expect(row).toBeGreaterThanOrEqual(Math.floor(name!));
  const mark = (index: number) =>
    panel
      .locator('.vr-choice-list > *')
      .nth(index)
      .locator('svg')
      .evaluate((svg) => getComputedStyle(svg).visibility);
  expect(await mark(0)).toBe('visible');
  expect(await mark(1)).toBe('hidden');
  await shoot(page, 'forced-long-en');
});

test('T6 an error is announced and reaches the field that has focus', async ({ page }) => {
  await harness(page, {
    ready: true,
    moreQueues: Array.from({ length: 12 }, (_, index) => `Support line ${index}`),
    transfers: anywhere,
  });
  const panel = await openTransfers(page);
  await select(page, 'Queues to transfer to', 'Selected queues only');
  const search = panel.getByRole('searchbox', { name: 'Search queues' });
  await search.fill('nothing');
  await panel.getByRole('button', { name: 'Save transfers', exact: true }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveAccessibleDescription(/Select at least one queue/);
  await expect(panel.getByRole('alert')).toHaveText(/Select at least one queue/);
});

test('T6 without another queue there is nothing to list', async ({ page }) => {
  await harness(page, { ready: true, noBackup: true, transfers: anywhere });
  const panel = await openTransfers(page);
  await expect(panel.getByText('There is no other voice queue yet')).toBeVisible();
  await panel.getByRole('button', { name: /Queues to transfer to/ }).click();
  await expect(
    page.getByRole('option', { name: 'Selected queues only', exact: true }),
  ).toHaveAttribute('aria-disabled', 'true');
});

test('T6 a Supervisor only reads, and a deployment without transfers has no tab', async ({
  page,
}) => {
  await harness(page, {
    ready: true,
    readOnly: true,
    transfers: { queues: 'LISTED', queueIds: [backupId], agents: 'LISTED', teamIds: [teamId] },
  });
  const panel = await openTransfers(page);
  await expect(panel.getByText('Backup queue', { exact: true })).toBeVisible();
  await expect(panel.getByText('Team', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(0);
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  await shoot(page, 'read-en');
  await page.unrouteAll();
  await harness(page, { ready: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(page.getByRole('tab', { name: 'Recording', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Transfers', exact: true })).toHaveCount(0);
});

test.describe('T6 in Thai', () => {
  test.use({ locale: 'th-TH' });
  for (const width of [1440, 768])
    test(`the Transfers tab fits at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await harness(page, {
        ready: true,
        moreQueues: Array.from({ length: 10 }, (_, index) => `Support line ${index + 1}`),
        transfers: { queues: 'LISTED', queueIds: [backupId], agents: 'LISTED', teamIds: [teamId] },
      });
      await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
      await page.getByRole('tab', { name: th('voiceRouting:tabs.transfers') }).click();
      await expect(page.getByRole('checkbox', { name: 'Backup queue' })).toBeChecked();
      await expectNoSeriousA11yViolations(page);
      await shoot(page, `listed-th-${width}`);
    });
});

test('AM2.3 a schedule that never opens is called out; a Supervisor only reads', async ({
  page,
}) => {
  await harness(page, { ready: true });
  await businessHours(page, { weekly: [] });
  const panel = await openHours(page);
  await select(page, 'Takes calls', 'Office');
  await expect(panel.getByText(/has no open hours/)).toBeVisible();
  await page.unrouteAll();
  await harness(page, { ready: true, readOnly: true });
  await businessHours(page);
  await openHours(page);
  await expect(panel.getByText('At any time', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(0);
});

test('AM2.3 a deployment without business hours has no hours tab', async ({ page }) => {
  await harness(page, { ready: true });
  await businessHours(page, { off: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(page.getByRole('tab', { name: 'Distribution', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Hours', exact: true })).toHaveCount(0);
});

test('AM2.3 schedules are loaded again on request, and a failure says so', async ({ page }) => {
  await harness(page, { ready: true });
  const options = { fail: true, officeStatus: 'ACTIVE' };
  await businessHours(page, options);
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('tab', { name: 'Hours', exact: true }).click();
  options.fail = false;
  await page.getByRole('tabpanel').getByRole('button', { name: 'Retry', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Queue hours', exact: true });
  await expect(panel.getByRole('heading', { name: 'Queue hours' })).toBeFocused();
  await select(page, 'Takes calls', 'Office');
  const reload = panel.getByRole('button', { name: 'Reload schedules' });
  options.fail = true;
  await reload.click();
  await expect(panel.getByRole('alert')).toContainText('could not be loaded');
  // switched off meanwhile: it stays visible, and cannot be saved
  options.fail = false;
  options.officeStatus = 'DRAFT';
  await reload.click();
  await expect(panel.getByText('The latest schedules are loaded')).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel.getByText(/no longer active/)).toBeVisible();
  await panel.getByLabel('Reason (1–500 characters)').fill('Office hours');
  await panel.getByRole('button', { name: 'Save queue hours', exact: true }).click();
  await expect(panel.getByRole('button', { name: /Takes calls$/ })).toBeFocused();
});

test('AM2.3 a schedule that is not in the list is never shown as open at any time', async ({
  page,
}) => {
  const newId = '66666666-6666-4666-8666-666666666666';
  await harness(page, {
    ready: true,
    taken: true,
    takenHours: { businessHoursId: newId, closedAction: 'HANGUP', closedQueueId: null },
  });
  const schedules = await businessHours(page);
  const panel = await openHours(page);
  await select(page, 'Takes calls', 'Office');
  await panel.getByLabel('Reason (1–500 characters)').fill('Office hours');
  await panel.getByRole('button', { name: 'Save queue hours', exact: true }).click();
  const before = schedules.reads();
  await panel.getByRole('button', { name: 'Load the latest values' }).click();
  await panel.getByRole('button', { name: 'Use the latest values' }).click();
  await expect(panel.getByRole('heading', { name: 'Queue hours' })).toBeFocused();
  await expect(panel.getByRole('button', { name: /Takes calls$/ })).toContainText(
    'Schedule not in the list',
  );
  await expect(panel.getByText(/Reload the schedules to see its hours/)).toBeVisible();
  expect(schedules.reads()).toBeGreaterThan(before);
});

async function expectNoSeriousA11yViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
    .analyze();
  const blocking = results.violations.filter((violation) =>
    ['serious', 'critical'].includes(violation.impact ?? ''),
  );
  expect(blocking.map((violation) => `${violation.id}: ${violation.nodes[0]?.target}`)).toEqual([]);
}

async function openRecording(page: Page) {
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await page.getByRole('tab', { name: 'Recording', exact: true }).click();
  return page.getByRole('region', { name: 'Recording and transcription', exact: true });
}

test('#991 AM2.4 an Admin records and transcribes the calls of a managed queue', async ({
  page,
}) => {
  const data = await harness(page, { ready: true, transcribes: true });
  const panel = await openRecording(page);
  const transcribe = panel.getByRole('switch', { name: 'Transcribe every call automatically' });
  const save = panel.getByRole('button', { name: 'Save recording settings', exact: true });
  await expect(transcribe).toBeDisabled();
  await expect(panel.getByText(/Turn recording on first/)).toBeVisible();
  await expect(save).toBeDisabled();
  await panel.getByText('Record the calls of this queue', { exact: true }).click();
  await panel.getByText('Agents can pause the recording', { exact: true }).click();
  await panel.getByText('Transcribe every call automatically', { exact: true }).click();
  await select(page, 'Language of the calls', 'English');
  await expectNoSeriousA11yViolations(page);
  await save.click();
  await expect(panel.getByLabel('Reason (1–500 characters)')).toBeFocused();
  await panel.getByLabel('Reason (1–500 characters)').fill('Quality');
  await save.click();
  await expect(panel.getByText('Settings saved. They apply to the next calls.')).toBeFocused();
  expect(data.writes[0]).toMatchObject({
    expectedRevision: 3,
    reason: 'Quality',
    recordingEnabled: true,
    recordingPauseEnabled: true,
    transcription: { mode: 'AUTOMATIC', language: 'en-US' },
  });
  expect(data.writes[0]).not.toHaveProperty('isActive');

  // without a recording nothing is transcribed
  await panel.getByText('Record the calls of this queue', { exact: true }).click();
  await expect(panel.getByText(/neither recorded nor transcribed/)).toBeVisible();
  await expect(transcribe).not.toBeChecked();
  await panel.getByLabel('Reason (1–500 characters)').fill('Stop');
  await save.click();
  await expect(panel.getByText('Settings saved. They apply to the next calls.')).toBeVisible();
  expect(data.writes[1]).toMatchObject({
    recordingEnabled: false,
    transcription: { mode: 'OFF', language: 'en-US' },
  });
});

test('AM2.4 a system without the transcription service says so, and recording still works', async ({
  page,
}) => {
  const data = await harness(page, { ready: true });
  const panel = await openRecording(page);
  await panel.getByText('Record the calls of this queue', { exact: true }).click();
  await expect(
    panel.getByRole('switch', { name: 'Transcribe every call automatically' }),
  ).toBeDisabled();
  await expect(panel.getByText(/not switched on in this system/)).toBeVisible();
  await panel.getByLabel('Reason (1–500 characters)').fill('Quality');
  await panel.getByRole('button', { name: 'Save recording settings', exact: true }).click();
  await expect(panel.getByText('Settings saved. They apply to the next calls.')).toBeVisible();
  expect(data.writes[0]).toMatchObject({ recordingEnabled: true });
  // only what changed is sent, so the audit names only that
  expect(data.writes[0]).not.toHaveProperty('transcription');
});

test('AM2.4 a Supervisor reads the recording settings', async ({ page }) => {
  await harness(page, { ready: true, readOnly: true });
  const panel = await openRecording(page);
  await expect(panel.getByText('Record the calls of this queue')).toBeVisible();
  await expect(panel.getByRole('switch')).toHaveCount(0);
  await expect(panel.getByRole('button')).toHaveCount(0);
});

test('AM2.4 a queue that transcribes while the service is off warns, also a Supervisor', async ({
  page,
}) => {
  const options = {
    ready: true,
    readOnly: false,
    transcription: { mode: 'AUTOMATIC', language: 'th-TH' },
  };
  await harness(page, options);
  const panel = await openRecording(page);
  const transcribe = panel.getByRole('switch', { name: 'Transcribe every call automatically' });
  await expect(transcribe).toBeEnabled();
  await expect(transcribe).toHaveAccessibleDescription(/sent to the configured/);
  await expect(panel.getByText(/cannot turn it on again/)).toBeVisible();
  options.readOnly = true;
  await openRecording(page);
  await expect(panel.getByText(/may not be transcribed/)).toBeVisible();
});

// ---------------------------------------------------------------------------------------------
// AM2.6 copying a queue

const copyId = '7a33ac96-d87d-4ca4-ab75-f27e40e943c1';

/** Answers for the copy of the queue of `harness`; `fail` refuses or loses one command, once */
async function copyServer(
  page: Page,
  fail: { path?: string; lost?: boolean; code?: string; status?: number } = {},
) {
  const copy: Record<string, unknown> = {
    id: copyId,
    teamId,
    legacy: false,
    voiceConfigVersion: 1,
    configRevision: 1,
    isActive: false,
    recordingEnabled: false,
    recordingPauseEnabled: false,
    transcription: { mode: 'OFF', language: 'th-TH' },
    distribution,
    hours: always,
  };
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const committed = new Map<unknown, unknown>();
  let failed = false;
  const answer = async (
    route: Parameters<Parameters<Page['route']>[1]>[0],
    path: string,
    apply: (body: Record<string, unknown>) => unknown,
  ) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push({ path, body });
    if (committed.has(body.commandId))
      return route.fulfill({ json: committed.get(body.commandId) });
    const failing = fail.path === path && !failed;
    if (failing) failed = true;
    if (failing && fail.code)
      return route.fulfill({ status: fail.status ?? 409, json: { code: fail.code } });
    const result = apply(body);
    committed.set(body.commandId, result);
    return failing && fail.lost ? route.abort('failed') : route.fulfill({ json: result });
  };
  await page.route('**/api/v1/tenant-voice/queues', (route) =>
    route.request().method() === 'POST'
      ? answer(route, 'create', (body) => ({
          ...Object.assign(copy, { name: body.name, teamId: body.teamId }),
        }))
      : route.fallback(),
  );
  await page.route(`**/api/v1/tenant-voice/queues/${copyId}`, (route) =>
    route.request().method() === 'PATCH'
      ? answer(
          route,
          'settings',
          ({ commandId: _, expectedRevision, reason, reasonCode, ...values }) => ({
            ...Object.assign(copy, values, {
              configRevision: Number(expectedRevision) + 1,
              ...(reason && reasonCode ? {} : { configRevision: -1 }),
            }),
          }),
        )
      : route.fulfill({ json: copy }),
  );
  await page.route(`**/api/v1/tenant-voice/queues/${copyId}/required-skills`, (route) =>
    route.request().method() === 'PUT'
      ? answer(route, 'skills', (body) => {
          copy.configRevision = Number(copy.configRevision) + 1;
          return { configRevision: copy.configRevision, items: body.items };
        })
      : route.fulfill({ json: { configRevision: copy.configRevision, items: [] } }),
  );
  return sent;
}
async function openCopy(page: Page) {
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  // the button moves down while what stands above it loads, and a click on a moving button is lost
  await expect(page.getByText('No eligible available Agent.', { exact: false })).toBeVisible();
  await expect(
    page.getByText('Latest terminal reason from server', { exact: false }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Copy this queue', exact: true }).click();
  const form = page.getByRole('region', { name: 'Copy the queue' });
  await expect(form.getByRole('heading')).toBeFocused();
  return form;
}

const startCopy = (form: Locator) =>
  form.getByRole('button', { name: 'Create the copy', exact: true }).click();
const goOn = (form: Locator) => form.getByRole('button', { name: 'Continue', exact: true }).click();
const copied = (page: Page) => page.getByRole('status').filter({ hasText: 'Copied to queue' });

test('AM2.6 an Admin copies a queue with its settings and skills', async ({ page }) => {
  await harness(page, { ready: true, transcription: { mode: 'AUTOMATIC', language: 'en-US' } });
  const sent = await copyServer(page);
  // typed in a tab but never saved
  const distributionTab = await openDistribution(page);
  await distributionTab.getByLabel('Queue priority').fill('7');
  await page.getByRole('button', { name: 'Copy this queue', exact: true }).click();
  const form = page.getByRole('region', { name: 'Copy the queue' });
  const name = form.getByLabel('Name of the new queue');
  await expect(name).toHaveValue('Voice queue (copy)');
  // this system has no transcription service: said before the copy is made
  await expect(form.getByText(/Transcription is off in the new queue/)).toBeVisible();
  const axe = await new AxeBuilder({ page }).include('.vr-copy').analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
  await name.fill(' ');
  await startCopy(form);
  await expect(form.getByText('Enter a name of 1–120 characters')).toBeVisible();
  await expect(name).toBeFocused();
  expect(sent).toEqual([]);
  await name.fill('Branch two');
  await startCopy(form);
  const done = copied(page);
  await expect(done).toBeFocused();
  await expect(done).toContainText('Branch two');
  await expect(done).toContainText('Transcription is off in the new queue');
  expect(sent.map(({ path }) => path)).toEqual(['create', 'settings', 'skills']);
  expect(sent[1]!.body).toMatchObject({
    expectedRevision: 1,
    reason: 'Copied from queue Voice queue',
    recordingEnabled: true,
    recordingPauseEnabled: false,
    transcription: { mode: 'OFF', language: 'en-US' },
    distribution,
    hours: always,
  });
  expect(sent[1]!.body).not.toHaveProperty('isActive');
  expect(sent[2]!.body).toMatchObject({ expectedRevision: 2, items: [{ skillId, minLevel: 2 }] });
  // the page is still the one of the original, with what was typed
  await expect(distributionTab.getByLabel('Queue priority')).toHaveValue('7');
  await done.getByRole('button', { name: 'Open the new queue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Branch two' })).toBeFocused();
  expect(page.url()).toContain(copyId);
  await expect(page.getByText(/This queue is a copy that is not finished/)).toHaveCount(0);
});

test('AM2.6 a copy that stops half way continues without doing a part twice', async ({ page }) => {
  for (const [fail, says] of [
    [{ path: 'settings', lost: true }, 'Check the connection'],
    [{ path: 'settings', code: 'CONFIG_BUSY' }, 'when the call ends'],
    [{ path: 'settings', code: 'UNAUTHORIZED', status: 401 }, 'Your session ended'],
    [{ path: 'create', lost: true }, 'We are not sure whether the new queue was created'],
  ] as const) {
    await page.unrouteAll();
    await harness(page, { ready: true });
    const sent = await copyServer(page, fail);
    const form = await openCopy(page);
    await startCopy(form);
    const alert = form.getByRole('alert');
    await expect(alert).toBeFocused();
    await expect(alert).toContainText(says);
    await expect(form.getByLabel('Name of the new queue')).toBeDisabled();
    if (fail.path === 'settings') await expect(alert).toContainText('not everything is copied yet');
    await goOn(form);
    await expect(copied(page)).toBeFocused();
    const tries = sent.filter(({ path }) => path === fail.path).map(({ body }) => body.commandId);
    expect(tries).toHaveLength(2);
    // a lost answer is asked for again; a refused command is a new one
    expect(new Set(tries).size).toBe('lost' in fail ? 1 : 2);
    expect(sent.filter(({ path }) => path === 'create').length).toBe(
      fail.path === 'create' ? 2 : 1,
    );
  }
});

test('AM2.6 a copy that was left half made says so on its page and can be finished there', async ({
  page,
}) => {
  await harness(page, { ready: true });
  const sent = await copyServer(page, { path: 'skills', code: 'CONFIG_BUSY' });
  const form = await openCopy(page);
  await startCopy(form);
  await expect(form.getByRole('alert')).toContainText('required skills were not copied');
  await form.getByRole('button', { name: 'Open the new queue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Voice queue (copy)' })).toBeFocused();
  const notice = page.getByText(/This queue is a copy that is not finished/);
  await expect(notice).toContainText('Still missing: required skills, after work');
  // copying the copy would go on with this one and write over it
  await expect(page.getByRole('button', { name: 'Copy this queue', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(notice).toBeVisible();
  await page.getByRole('button', { name: 'Copy the rest', exact: true }).click();
  const rest = page.getByRole('region', { name: 'Copy the rest' });
  await expect(rest.getByRole('heading')).toBeFocused();
  await goOn(rest);
  await expect(copied(page)).toBeFocused();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copy this queue', exact: true })).toBeFocused();
  await expect(notice).toHaveCount(0);
  expect(sent.map(({ path }) => path)).toEqual(['create', 'settings', 'skills', 'skills']);

  // the Admin may also set the rest without the copy
  await page.unrouteAll();
  await harness(page, { ready: true });
  await copyServer(page, { path: 'settings', code: 'VALIDATION_FAILED', status: 400 });
  const again = await openCopy(page);
  await startCopy(again);
  await expect(again.getByRole('alert')).toContainText('set this part yourself');
  await again.getByRole('button', { name: 'Open the new queue', exact: true }).click();
  await page.getByRole('button', { name: 'Set the rest myself', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Voice queue (copy)' })).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test('AM2.6 the after-work settings are copied; a default that is switched off is left out', async ({
  page,
}) => {
  for (const enabled of [true, false]) {
    await page.unrouteAll();
    await harness(page, { ready: true });
    await copyServer(page);
    const saved: unknown[] = [];
    const entry = {
      queueId,
      queueName: 'Voice queue',
      setId: null,
      required: true,
      defaultDispositionId: assistedId,
      wrapupLimitSec: 90,
      noteTemplate: 'Reason:',
      updatedAt: '2026-12-15T01:00:00.000Z',
    };
    const target = {
      ...entry,
      queueId: copyId,
      defaultDispositionId: null,
      wrapupLimitSec: null,
      noteTemplate: null,
      updatedAt: null,
    };
    await page.route('**/api/v1/dispositions**', (route) => {
      if (route.request().method() !== 'GET') {
        expect(route.request().url()).toContain(copyId);
        saved.push(route.request().postDataJSON());
        return route.fulfill({ json: { ...target, updatedAt: '2026-12-16T01:00:00.000Z' } });
      }
      return route.fulfill({
        json: {
          canEdit: true,
          limits: { dispositions: 200, sets: 50, itemsPerSet: 50 },
          dispositions: [
            {
              id: assistedId,
              code: 'ASSISTED',
              nameTh: 'Assisted',
              nameEn: 'Assisted',
              category: null,
              outcomeKind: 'ASSISTED',
              enabled,
              updatedAt: '2026-12-15T00:00:00.000Z',
            },
          ],
          sets: [],
          queues: [entry, target],
        },
      });
    });
    const form = await openCopy(page);
    await startCopy(form);
    await expect(copied(page)).toBeFocused();
    expect(saved).toEqual([
      expect.objectContaining({
        expectedUpdatedAt: null,
        required: true,
        defaultDispositionId: enabled ? assistedId : null,
        wrapupLimitSec: enabled ? 90 : null,
        noteTemplate: 'Reason:',
      }),
    ]);
    await expect(page.getByText(/default disposition and the after-work/)).toHaveCount(
      enabled ? 0 : 1,
    );
  }
});

test('AM2.6 a name that is taken can be changed; a Supervisor cannot copy', async ({ page }) => {
  await harness(page, { ready: true });
  const sent = await copyServer(page, { path: 'create', code: 'IDENTITY_CONFLICT' });
  const form = await openCopy(page);
  const name = form.getByLabel('Name of the new queue');
  await startCopy(form);
  await expect(form.getByText('A queue with this name exists. Use another name.')).toBeVisible();
  await expect(name).toBeFocused();
  await name.fill('Another name');
  await expect(form.getByText('A queue with this name exists. Use another name.')).toHaveCount(0);
  await startCopy(form);
  await expect(copied(page)).toContainText('Another name');
  expect(sent.filter(({ path }) => path === 'create')[1]!.body.name).toBe('Another name');

  await page.unrouteAll();
  await harness(page, { ready: true, readOnly: true });
  await page.goto(`/?view=voice-routing&resource=${queueId}&tenant=demo`);
  await expect(page.getByRole('heading', { name: 'Voice queue', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy this queue' })).toHaveCount(0);
});
