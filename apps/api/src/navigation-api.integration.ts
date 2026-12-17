/**
 * D1.12 (#451): the Navigation API on real Postgres with the role `dcontact_app` (NOBYPASSRLS)
 *
 * acceptance that must not be waived:
 * - different roles/plans get different lists, and an app without permission is not in the response at all
 * - two-tenant isolation of user pins and the tenant defaults
 * - over 15 / revision mismatch / app without permission → the defined error (an app without permission answers like one that does not exist)
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { VerifiedOidcClaims } from '@d-contact/workspace-session';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import {
  NAVIGATION_DATABASE,
  NAVIGATION_REGISTRY_PROVIDER,
  NavigationController,
} from './navigation-api.js';

const APPLICATION_DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';

type TenantKey = 'journeyPlan' | 'emptyPlan' | 'legacy';

async function harness(t: TestContext) {
  const owner = new PrismaClient();
  const application = new PrismaClient({ datasources: { db: { url: APPLICATION_DATABASE_URL } } });
  const tenants: Record<TenantKey, string> = {
    journeyPlan: randomUUID(),
    emptyPlan: randomUUID(),
    legacy: randomUUID(),
  };
  // the same user id in two tenants — pins must not mix (PK = tenant + user)
  const sharedUserId = randomUUID();
  const otherUserId = randomUUID();

  for (const id of Object.values(tenants)) {
    await owner.tenant.create({
      data: {
        id,
        name: `D1.12 nav ${id.slice(0, 8)}`,
        slug: `d1-12-nav-${id.slice(0, 8)}`,
        sipDomain: `${id.slice(0, 8)}.d1-12-nav.test`,
      },
    });
  }
  const bind = (tenantId: string, entitlements: Record<string, number | boolean>) =>
    owner.tenantPlanBinding.create({
      data: {
        tenantId,
        planCode: 'growth',
        planVersion: 1,
        snapshotDigest: 'b'.repeat(64),
        entitlements,
        provisioningRequestId: randomUUID(),
      },
    });
  await bind(tenants.journeyPlan, { agent_seats: 25, module_journey: true });
  await bind(tenants.emptyPlan, { agent_seats: 5 });

  const tokens = new Map<string, { tenant: TenantKey; roles: string[]; userId: string }>([
    ['journey-admin', { tenant: 'journeyPlan', roles: ['admin'], userId: sharedUserId }],
    ['journey-agent', { tenant: 'journeyPlan', roles: ['agent'], userId: otherUserId }],
    ['journey-supervisor', { tenant: 'journeyPlan', roles: ['supervisor'], userId: randomUUID() }],
    ['empty-admin', { tenant: 'emptyPlan', roles: ['admin'], userId: randomUUID() }],
    ['legacy-admin', { tenant: 'legacy', roles: ['admin'], userId: sharedUserId }],
    ['legacy-agent', { tenant: 'legacy', roles: ['agent'], userId: randomUUID() }],
  ]);
  const verifier = {
    verifyAccessToken: async (token: string): Promise<VerifiedOidcClaims> => {
      const entry = tokens.get(token);
      if (!entry) throw new Error('invalid token');
      const tenantId = tenants[entry.tenant];
      const slug = `d1-12-nav-${tenantId.slice(0, 8)}`;
      return {
        tenant_id: tenantId,
        tenant_slug: slug,
        organization: { [slug]: { tenant_id: [tenantId] } },
        azp: 'agent-desktop',
        sub: entry.userId,
        preferred_username: token,
        exp: 2_000_000_000,
        realm_access: { roles: entry.roles },
        dc_user_id: entry.userId,
        sid: `session-${token}`,
      };
    },
  };

  @Module({
    controllers: [NavigationController],
    providers: [
      { provide: NAVIGATION_DATABASE, useValue: application },
      NAVIGATION_REGISTRY_PROVIDER,
      { provide: OIDC_ACCESS_TOKEN_VERIFIER, useValue: verifier },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: APP_GUARD, useClass: OidcGlobalGuard },
    ],
  })
  class TestModule {}

  const app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;

  t.after(async () => {
    await app.close();
    const ids = Object.values(tenants);
    await owner.tenantUiFlag.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.navigationAuditEvent.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.navigationUserPins.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.navigationTenantDefaultPins.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.tenantPlanBinding.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.user.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.tenant.deleteMany({ where: { id: { in: ids } } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });

  const call = async (method: 'GET' | 'PUT', path: string, token: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        'x-correlation-id': 'd1-12-test',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : undefined };
  };
  const navigation = (token: string) => call('GET', 'me/navigation', token);
  const putPins = (token: string, body: unknown) => call('PUT', 'me/navigation/pins', token, body);
  const putDefault = (token: string, body: unknown) =>
    call('PUT', 'tenant/navigation/default-pins', token, body);

  return { owner, application, tenants, navigation, putPins, putDefault, otherUserId };
}

const appIds = (body: { apps: { id: string }[] }) => body.apps.map((app) => app.id);

test('Agent history uses the active domain AGENT for both menu display and pinning, not a composite role', async (t) => {
  const { owner, tenants, navigation, putPins, otherUserId } = await harness(t);
  await owner.user.create({
    data: {
      id: otherUserId,
      tenantId: tenants.journeyPlan,
      email: `history-${otherUserId}@test.local`,
      passwordHash: 'synthetic',
      displayName: 'Synthetic Agent',
      role: 'AGENT',
    },
  });
  assert.ok(appIds((await navigation('journey-agent')).json).includes('agent-history'));
  for (const role of ['SUPERVISOR', 'ADMIN'] as const) {
    await owner.user.update({ where: { id: otherUserId }, data: { role } });
    assert.equal(appIds((await navigation('journey-agent')).json).includes('agent-history'), false);
    assert.equal(
      (await putPins('journey-agent', { appIds: ['agent-history'], expectedRevision: 0 })).status,
      422,
    );
  }
  await owner.user.update({ where: { id: otherUserId }, data: { role: 'AGENT', isActive: false } });
  assert.equal(appIds((await navigation('journey-agent')).json).includes('agent-history'), false);
});

test('different roles and plans get different lists, and an invisible app is not in the response at all', async (t) => {
  const { navigation } = await harness(t);

  const journeyAdmin = await navigation('journey-admin');
  assert.equal(journeyAdmin.status, 200);
  assert.deepEqual(appIds(journeyAdmin.json), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'journeys',
    'tenant-people',
    'customers',
  ]);
  assert.ok(
    !journeyAdmin.text.includes('contact-governance'),
    'the plan does not include governance',
  );
  assert.ok(!journeyAdmin.text.includes('navigation.apps.contactGovernance'));
  assert.deepEqual(
    journeyAdmin.json.groups.map((group: { id: string }) => group.id),
    ['live', 'automation', 'operations', 'settings'],
  );
  assert.deepEqual(journeyAdmin.json.apps[3], {
    id: 'journeys',
    groupId: 'automation',
    labelKey: 'navigation.apps.journeys',
    hostApp: 'console',
    path: '/?view=journeys',
  });

  // #651: work areas on the rail + submenu — filtered by role/plan on the server and empty areas are not sent
  assert.deepEqual(journeyAdmin.json.areas, [
    {
      id: 'home',
      labelKey: 'navigation.areas.home',
      sections: [{ id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'home' }] }],
    },
    {
      id: 'workspace',
      labelKey: 'navigation.areas.workspace',
      sections: [
        {
          id: 'work',
          labelKey: 'navigation.sections.work',
          items: [{ appId: 'agent-workspace' }],
        },
      ],
    },
    {
      id: 'supervisor',
      labelKey: 'navigation.areas.supervisor',
      sections: [
        {
          id: 'live',
          labelKey: 'navigation.sections.live',
          items: [{ appId: 'supervisor-workspace' }],
        },
      ],
    },
    {
      id: 'journeys',
      labelKey: 'navigation.areas.journeys',
      sections: [
        { id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'journeys' }] },
      ],
    },
    {
      id: 'customers',
      labelKey: 'navigation.areas.customers',
      sections: [
        {
          id: 'customers',
          labelKey: 'navigation.sections.customers',
          items: [{ appId: 'customers' }],
        },
      ],
    },
    {
      id: 'people',
      labelKey: 'navigation.areas.people',
      sections: [
        {
          id: 'accounts',
          labelKey: 'navigation.sections.accounts',
          items: [
            {
              appId: 'tenant-people',
              pages: [
                {
                  id: 'users',
                  labelKey: 'navigation.pages.tenantPeople.users',
                  path: '/?view=tenant-people',
                },
                {
                  id: 'agent-skills',
                  labelKey: 'navigation.pages.tenantPeople.agentSkills',
                  path: '/?view=tenant-people&section=agent-skills',
                },
              ],
            },
          ],
        },
      ],
    },
  ]);
  assert.ok(!journeyAdmin.text.includes('navigation.areas.governance'));
  assert.ok(!journeyAdmin.text.includes('navigation.areas.integrations'));

  const journeyAgent = await navigation('journey-agent');
  assert.deepEqual(appIds(journeyAgent.json), ['home', 'agent-workspace']);
  assert.deepEqual(
    journeyAgent.json.areas.map((area: { id: string }) => area.id),
    ['home', 'workspace'],
    'the agent sees a single area, no empty area',
  );
  for (const hidden of ['supervisor-workspace', 'journeys', 'contact-governance']) {
    assert.ok(!journeyAgent.text.includes(hidden), `the agent must not see ${hidden}`);
  }
  assert.equal(journeyAgent.json.tenantDefaultPins, undefined, 'ADMIN only');

  const emptyAdmin = await navigation('empty-admin');
  assert.deepEqual(appIds(emptyAdmin.json), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'tenant-people',
    'customers',
  ]);

  // a tenant with no plan binding (pre-A1) — role only (decided in #451)
  const legacyAdmin = await navigation('legacy-admin');
  assert.deepEqual(appIds(legacyAdmin.json), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'journeys',
    'contact-governance',
    'dphone-embedding',
    'tenant-people',
    'customers',
  ]);
  assert.deepEqual(legacyAdmin.json.pins, {
    appIds: [
      'home',
      'agent-workspace',
      'supervisor-workspace',
      'journeys',
      'contact-governance',
      'dphone-embedding',
      'tenant-people',
      'customers',
    ],
    source: 'SYSTEM',
    revision: 0,
  });
  assert.deepEqual(legacyAdmin.json.limits, { maxPins: 15 });
  assert.deepEqual(
    legacyAdmin.json.features,
    { shellV2: false, shellV3: false },
    'the flags are off by default',
  );
  assert.deepEqual(
    legacyAdmin.json.workspaceRail.map((button: { id: string }) => button.id),
    ['work', 'team', 'more'],
    'the rail places only visible apps; home has no button',
  );
  assert.equal(
    legacyAdmin.json.managementAreas[0].id,
    'home',
    'the management center starts at Home',
  );
});

test('ui.shell.v2 belongs to the tenant: enabling it for one tenant does not affect another and the app cannot write the flag itself', async (t) => {
  const { owner, application, navigation, tenants } = await harness(t);
  await owner.tenantUiFlag.create({
    data: {
      tenantId: tenants.journeyPlan,
      flagKey: 'ui.shell.v2',
      enabled: true,
      reason: 'D1.13 test',
      updatedByActor: 'test',
    },
  });

  assert.deepEqual((await navigation('journey-agent')).json.features, {
    shellV2: true,
    shellV3: false,
  });
  assert.deepEqual((await navigation('legacy-admin')).json.features, {
    shellV2: false,
    shellV3: false,
  });

  // #1158: ui.shell.v3 is a separate row of the same table — v2 stays as it was
  await owner.tenantUiFlag.create({
    data: {
      tenantId: tenants.journeyPlan,
      flagKey: 'ui.shell.v3',
      enabled: true,
      reason: '#1158 test',
      updatedByActor: 'test',
    },
  });
  assert.deepEqual((await navigation('journey-agent')).json.features, {
    shellV2: true,
    shellV3: true,
  });
  assert.deepEqual((await navigation('legacy-admin')).json.features, {
    shellV2: false,
    shellV3: false,
  });

  await assert.rejects(
    withTenantDatabaseTransaction(application, tenants.legacy, (tx) =>
      tx.tenantUiFlag.create({
        data: {
          tenantId: tenants.legacy,
          flagKey: 'ui.shell.v2',
          enabled: true,
          reason: 'self-enable',
          updatedByActor: 'app',
        },
      }),
    ),
    /permission denied/,
  );
});

test('user pins: revision, the cap of 15, an app without permission answers like one that does not exist', async (t) => {
  const { navigation, putPins } = await harness(t);

  const created = await putPins('journey-admin', {
    appIds: ['journeys', 'agent-workspace'],
    expectedRevision: 0,
  });
  assert.equal(created.status, 200);
  assert.deepEqual(created.json, { appIds: ['journeys', 'agent-workspace'], revision: 1 });
  assert.deepEqual((await navigation('journey-admin')).json.pins, {
    appIds: ['journeys', 'agent-workspace'],
    source: 'USER',
    revision: 1,
  });

  const stale = await putPins('journey-admin', { appIds: [], expectedRevision: 0 });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.json, { code: 'REVISION_CONFLICT', safeParams: { currentRevision: 1 } });
  const staleUpdate = await putPins('journey-admin', { appIds: [], expectedRevision: 7 });
  assert.equal(staleUpdate.status, 409);

  const updated = await putPins('journey-admin', { appIds: [], expectedRevision: 1 });
  assert.deepEqual(updated.json, { appIds: [], revision: 2 });

  const tooMany = await putPins('journey-admin', {
    appIds: Array.from({ length: 16 }, (_, i) => `app-${i}`),
    expectedRevision: 2,
  });
  assert.equal(tooMany.status, 422);
  assert.deepEqual(tooMany.json, { code: 'PIN_LIMIT_EXCEEDED', safeParams: { limit: 15 } });

  const hidden = await putPins('journey-admin', {
    appIds: ['contact-governance'],
    expectedRevision: 2,
  });
  const unknown = await putPins('journey-admin', { appIds: ['no-such-app'], expectedRevision: 2 });
  assert.equal(hidden.status, 422);
  assert.deepEqual(hidden.json, { code: 'APP_NOT_AVAILABLE', safeParams: { field: 'appIds' } });
  assert.equal(unknown.status, hidden.status);
  assert.equal(unknown.text, hidden.text, 'must not reveal that an app without permission exists');

  // an agent cannot pin a supervisor app, even if the app is in the plan
  const agentPinsSupervisor = await putPins('journey-agent', {
    appIds: ['supervisor-workspace'],
    expectedRevision: 0,
  });
  assert.equal(agentPinsSupervisor.status, 422);

  for (const body of [
    { appIds: ['agent-workspace', 'agent-workspace'], expectedRevision: 2 },
    { appIds: 'agent-workspace', expectedRevision: 2 },
    { appIds: [], expectedRevision: -1 },
    { appIds: [], expectedRevision: 2, tenantId: 'x' },
  ]) {
    const malformed = await putPins('journey-admin', body);
    assert.equal(malformed.status, 400, JSON.stringify(body));
    assert.equal(malformed.json.code, 'REQUEST_MALFORMED');
  }
  assert.equal(
    (await navigation('journey-admin')).json.pins.revision,
    2,
    'a rejected request does not touch data',
  );
});

test('concurrent requests at the same revision: only one request succeeds', async (t) => {
  const { putPins } = await harness(t);
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      putPins('journey-supervisor', { appIds: ['agent-workspace'], expectedRevision: 0 }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
});

test('tenant defaults: ADMIN only, audit, a new user sees this set and a user can override it', async (t) => {
  const { owner, navigation, putDefault, putPins, tenants } = await harness(t);

  const byAgent = await putDefault('journey-agent', { appIds: [], expectedRevision: 0 });
  assert.equal(byAgent.status, 403);

  const notEntitled = await putDefault('journey-admin', {
    appIds: ['contact-governance'],
    expectedRevision: 0,
  });
  assert.equal(notEntitled.status, 422);
  assert.equal(notEntitled.json.code, 'APP_NOT_AVAILABLE');

  // an ADMIN can put a supervisor app in the starter set (per plan) — an agent reading it is filtered out automatically
  const saved = await putDefault('journey-admin', {
    appIds: ['journeys', 'agent-workspace'],
    expectedRevision: 0,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { appIds: ['journeys', 'agent-workspace'], revision: 1 });

  assert.deepEqual((await navigation('journey-agent')).json.pins, {
    appIds: ['agent-workspace'],
    source: 'TENANT',
    revision: 0,
  });
  assert.deepEqual((await navigation('journey-admin')).json.tenantDefaultPins, {
    appIds: ['journeys', 'agent-workspace'],
    revision: 1,
  });

  const stale = await putDefault('journey-admin', { appIds: [], expectedRevision: 0 });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.json.safeParams, { currentRevision: 1 });

  await putPins('journey-agent', { appIds: [], expectedRevision: 0 });
  assert.deepEqual((await navigation('journey-agent')).json.pins.source, 'USER');

  const audit = await owner.navigationAuditEvent.findMany({
    where: { tenantId: tenants.journeyPlan },
  });
  assert.equal(audit.length, 1, 'a rejected request writes no audit');
  assert.equal(audit[0]!.action, 'TENANT_DEFAULT_PINS_UPDATED');
  assert.equal(audit[0]!.correlationId, 'd1-12-test');
  assert.deepEqual(audit[0]!.details, {
    beforeAppIds: null,
    afterAppIds: ['journeys', 'agent-workspace'],
    revision: 1,
  });
});

test('two-tenant isolation: pins and defaults do not cross tenants even with the same user id', async (t) => {
  const { navigation, putPins, putDefault } = await harness(t);

  await putPins('journey-admin', { appIds: ['journeys'], expectedRevision: 0 });
  await putDefault('journey-admin', { appIds: ['journeys'], expectedRevision: 0 });

  const legacy = await navigation('legacy-admin');
  assert.equal(legacy.json.pins.source, 'SYSTEM');
  assert.equal(legacy.json.pins.revision, 0);
  assert.deepEqual(legacy.json.tenantDefaultPins, { appIds: [], revision: 0 });
  assert.equal((await navigation('legacy-agent')).json.pins.source, 'SYSTEM');

  // the same user id in another tenant starts at its own revision 0
  const ownRow = await putPins('legacy-admin', {
    appIds: ['contact-governance'],
    expectedRevision: 0,
  });
  assert.equal(ownRow.status, 200);
  assert.deepEqual((await navigation('journey-admin')).json.pins.appIds, ['journeys']);
});

test('audit is append-only for the app role, and RLS hides rows of another tenant', async (t) => {
  const { application, putDefault, tenants } = await harness(t);
  await putDefault('journey-admin', { appIds: [], expectedRevision: 0 });

  for (const statement of [
    `UPDATE navigation_audit_events SET action = action`,
    `DELETE FROM navigation_audit_events`,
  ]) {
    await assert.rejects(
      withTenantDatabaseTransaction(application, tenants.journeyPlan, (tx) =>
        tx.$executeRawUnsafe(statement),
      ),
      /permission denied/,
      statement,
    );
  }
  const own = await withTenantDatabaseTransaction(application, tenants.journeyPlan, (tx) =>
    tx.navigationTenantDefaultPins.count(),
  );
  const fromOtherTenant = await withTenantDatabaseTransaction(application, tenants.legacy, (tx) =>
    Promise.all([
      tx.navigationTenantDefaultPins.count({ where: { tenantId: tenants.journeyPlan } }),
      tx.navigationAuditEvent.count({ where: { tenantId: tenants.journeyPlan } }),
    ]),
  );
  assert.equal(own, 1);
  assert.deepEqual(
    fromOtherTenant,
    [0, 0],
    'RLS hides rows of another tenant even when tenantId is given directly',
  );
});

test('tenant defaults: two admins send the same revision at the same time — only one succeeds and the 409 reports the real latest revision', async (t) => {
  const { putDefault } = await harness(t);
  await putDefault('journey-admin', { appIds: [], expectedRevision: 0 });
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      putDefault('journey-admin', { appIds: ['journeys'], expectedRevision: 1 }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  for (const conflict of results.filter((r) => r.status === 409)) {
    assert.deepEqual(conflict.json.safeParams, { currentRevision: 2 });
  }
});
