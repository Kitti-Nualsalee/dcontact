/**
 * #1340 (B1) on real Postgres with the app role (`dcontact_app`, RLS), through the mounted controllers:
 * - only the Admin reads and saves the template; a template that breaks the rules is refused; every change is audited
 *   and shows in the configuration history
 * - the render answers per call: privacy levels and hidden caller, moment, embedded lease, tenant and Agent isolation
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
import { readConfigHistory } from './config-history.js';
import {
  CRM_URL_DATABASE,
  CRM_URL_RENDER_SERVICE,
  CrmScreenPopController,
  CrmUrlController,
} from './crm-url-api.js';
import { CrmUrlRenderService } from './crm-url.js';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import {
  ContactGovernanceDisclosureCheck,
  ScreenPopService,
  type TeamSegmentViewScope,
} from './screen-pop.js';

const owner = new PrismaClient();
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});

function claims(token: string): VerifiedOidcClaims {
  const [tenantId, userId, role] = token.split('|');
  const tenantSlug = `tenant-${tenantId}`;
  return {
    tenant_id: tenantId,
    tenant_slug: tenantSlug,
    organization: { [tenantSlug]: { tenant_id: [tenantId] } },
    dc_user_id: userId,
    sid: `session-${userId}`,
    exp: 2_000_000_000,
    realm_access: { roles: [role!] },
  };
}

const TEMPLATE = 'https://crm.example.test/customers?phone={phone}&call={interactionId}&q={queue}';

async function setup(t: TestContext) {
  const view = { allowed: true };
  const scope: TeamSegmentViewScope = { canView: async () => view.allowed };
  const tenants = await Promise.all(
    [0, 1].map(async () => {
      const tenantId = randomUUID();
      const slug = `crm-${tenantId.slice(0, 8)}`;
      const users = { admin: randomUUID(), agent: randomUUID(), other: randomUUID() };
      await owner.tenant.create({
        data: { id: tenantId, name: slug, slug, sipDomain: `${tenantId}.crm.test` },
      });
      await owner.user.createMany({
        data: [
          { id: users.admin, role: 'ADMIN' as const },
          { id: users.agent, role: 'AGENT' as const },
          { id: users.other, role: 'AGENT' as const },
        ].map((user) => ({
          ...user,
          tenantId,
          email: `${user.id}@crm.test`,
          passwordHash: 'test',
          displayName: user.role,
        })),
      });
      return { tenantId, users };
    }),
  );
  const [a, b] = tenants as [(typeof tenants)[0], (typeof tenants)[0]];

  const screenPop = new ScreenPopService(application, {
    hostOriginOfLease: async () => null,
    screenPopLevel: async () => 'off',
    disclosure: new ContactGovernanceDisclosureCheck(application, scope),
  });
  const render = new CrmUrlRenderService(application, {
    screenPop,
    disclosure: new ContactGovernanceDisclosureCheck(application, scope),
  });

  @Module({
    controllers: [CrmUrlController, CrmScreenPopController],
    providers: [
      { provide: CRM_URL_DATABASE, useValue: application },
      { provide: CRM_URL_RENDER_SERVICE, useValue: render },
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: { verifyAccessToken: async (token: string) => claims(token) },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
      { provide: APP_GUARD, useClass: OidcGlobalGuard },
    ],
  })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  t.after(async () => {
    await app.close();
    for (const { tenantId } of tenants) {
      await owner.$executeRaw`DELETE FROM interactions WHERE tenant_id = ${tenantId}::uuid`;
      await owner.agentWorkSessionLease.deleteMany({ where: { tenantId } });
      await owner.queue.deleteMany({ where: { tenantId } });
      await owner.contact.deleteMany({ where: { tenantId } });
      await owner.tenantCrmUrlAuditEvent.deleteMany({ where: { tenantId } });
      await owner.tenantCrmUrlSetting.deleteMany({ where: { tenantId } });
      await owner.user.deleteMany({ where: { tenantId } });
      await owner.tenant.deleteMany({ where: { id: tenantId } });
    }
  });

  const call = async (
    who: { tenantId: string; users: Record<string, string> },
    role: 'admin' | 'agent' | 'other',
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${who.tenantId}|${who.users[role]}|${role === 'admin' ? 'admin' : 'agent'}`,
        'content-type': 'application/json',
        'x-correlation-id': 'corr-crm',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };

  const queue = await owner.queue.create({
    data: { tenantId: a.tenantId, name: 'Sales', channels: ['VOICE'] },
  });
  const contactId = randomUUID();
  await owner.contact.create({ data: { id: contactId, tenantId: a.tenantId, displayName: 'Ann' } });
  const interaction = async (
    who: typeof a,
    input: {
      agent?: 'agent' | 'other';
      caller?: string;
      contact?: string | null;
      queued?: boolean;
      state?: string;
    },
  ) => {
    const id = randomUUID();
    const metadata = JSON.stringify({ caller: input.caller ?? '0812345678' });
    const contact = input.contact === undefined ? contactId : input.contact;
    await owner.$executeRaw`
      INSERT INTO interactions (id, tenant_id, channel, direction, state, agent_id, contact_id, queue_id, metadata)
      VALUES (${id}::uuid, ${who.tenantId}::uuid, 'VOICE', 'INBOUND', ${input.state ?? 'ACTIVE'}::"InteractionStateType",
              ${who.users[input.agent ?? 'agent']}::uuid, ${contact}::uuid,
              ${input.queued === false ? null : queue.id}::uuid, ${metadata}::jsonb)`;
    return id;
  };
  const lease = (who: typeof a, surface: 'dphone' | 'embedded') =>
    owner.agentWorkSessionLease.create({
      data: {
        id: randomUUID(),
        tenantId: who.tenantId,
        userId: who.users.agent!,
        surface,
        ...(surface === 'embedded' ? { hostOrigin: 'https://host.example.test' } : {}),
        acquiredAt: new Date(),
        heartbeatAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
  const save = (
    who: typeof a,
    expectedRevision: number,
    urlTemplate: string,
    openOn = 'ANSWERED',
  ) =>
    call(who, 'admin', 'PUT', '/api/v1/tenant/crm-url', { expectedRevision, urlTemplate, openOn });
  return { a, b, call, save, interaction, lease, view, contactId, queue };
}

test('#1340 the Admin sets the template; others, bad templates and stale saves are refused; changes are audited', async (t) => {
  const { a, b, call, save } = await setup(t);
  const read = (who: typeof a) => call(who, 'admin', 'GET', '/api/v1/tenant/crm-url');

  assert.deepEqual((await read(a)).body.settings, {
    revision: 0,
    urlTemplate: '',
    openOn: 'ANSWERED',
  });
  assert.equal(
    (await save(a, 0, '')).body.settings.revision,
    0,
    'nothing changed, nothing written',
  );

  for (const bad of [
    'http://crm.example.test/{phone}',
    'https://user:pw@crm.example.test/{phone}',
    'https://crm.example.test/{name}',
    'https://{queue}.example.test/',
    'javascript:alert(1)',
  ]) {
    const refused = await save(a, 0, bad);
    assert.equal(refused.status, 400, bad);
    assert.equal(refused.body.error.field, 'urlTemplate');
  }
  assert.equal((await save(a, 0, TEMPLATE, 'SOMETIMES')).status, 400);

  const saved = await save(a, 0, TEMPLATE, 'RINGING');
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.settings, { revision: 1, urlTemplate: TEMPLATE, openOn: 'RINGING' });
  assert.equal(saved.body.origin, 'https://crm.example.test');
  assert.equal((await save(a, 0, '')).status, 409);

  // the Agent can not read or write the template; another tenant sees none of it
  assert.equal((await call(a, 'agent', 'GET', '/api/v1/tenant/crm-url')).status, 403);
  assert.equal((await call(a, 'agent', 'PUT', '/api/v1/tenant/crm-url', {})).status, 403);
  assert.equal((await read(b)).body.settings.urlTemplate, '');

  await save(a, 1, TEMPLATE, 'ANSWERED');
  const history = await readConfigHistory(
    application,
    { ...a.users, tenantId: a.tenantId, userId: a.users.admin!, roles: ['admin'] },
    {},
  );
  assert.deepEqual(
    history.items.map((item) => [item.object.type, item.changes.map((change) => change.field)]),
    [
      ['crmUrl', ['openOn']],
      ['crmUrl', ['urlTemplate', 'openOn']],
    ],
  );
  await withTenantDatabaseTransaction(application, a.tenantId, async (tx) => {
    const events = await tx.tenantCrmUrlAuditEvent.findMany();
    assert.equal(events.length, 2);
    // the template itself is never kept: only its site and a hash
    for (const event of events)
      assert.doesNotMatch(
        JSON.stringify([event.before, event.after]),
        /phone=|\{phone\}|customers/,
      );
    assert.match(JSON.stringify(events), /https:\/\/crm\.example\.test sha256:[0-9a-f]{16}/);
  });
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.tenantCrmUrlAuditEvent.deleteMany({}),
    ),
  );
});

test('#1340 the render follows the privacy rules, the moment, the embedded lease and the isolation', async (t) => {
  const { a, b, call, save, interaction, lease, view, contactId } = await setup(t);
  const render = (
    who: typeof a,
    id: string,
    moment = 'ANSWERED',
    role: 'agent' | 'other' = 'agent',
  ) =>
    call(who, role, 'POST', '/api/v1/workspace/agent/crm-screen-pop', {
      interactionId: id,
      moment,
    });
  const id = await interaction(a, {});

  // no template: off
  assert.deepEqual((await render(a, id)).body, { status: 'off' });

  await save(a, 0, TEMPLATE);
  const opened = (await render(a, id)).body;
  assert.equal(opened.status, 'open');
  assert.equal(
    opened.url,
    `https://crm.example.test/customers?phone=0812345678&call=${id}&q=Sales`,
  );
  assert.equal(opened.origin, 'https://crm.example.test');
  // the default opens on answer, not while it rings
  assert.deepEqual((await render(a, id, 'RINGING')).body, { status: 'later' });

  // the moment RINGING also accepts the answer
  await save(a, 1, TEMPLATE, 'RINGING');
  assert.equal((await render(a, id, 'RINGING')).body.status, 'open');
  assert.equal((await render(a, id, 'ANSWERED')).body.status, 'open');

  // a withheld number is empty: a template that needs only the number (plus ids that name no customer) opens nothing
  const hidden = await interaction(a, { caller: 'anonymous' });
  assert.deepEqual((await render(a, hidden)).body, { status: 'no_identifier' });
  await save(a, 2, 'https://crm.example.test/c/{phone}', 'RINGING');
  assert.deepEqual((await render(a, hidden)).body, { status: 'no_identifier' });
  assert.equal((await render(a, id)).body.status, 'open');
  // contactId is an identifier too
  await save(a, 3, 'https://crm.example.test/c/{phone}/{contactId}', 'RINGING');
  const contactUrl = (await render(a, hidden)).body.url;
  assert.equal(contactUrl, `https://crm.example.test/c//${contactId}`);

  // a team without VIEW scope on the contact gets only the interaction id: nothing of the customer is in the URL
  view.allowed = false;
  assert.deepEqual((await render(a, id)).body, { status: 'no_identifier' });
  await save(a, 4, 'https://crm.example.test/x?call={interactionId}&q={queue}', 'RINGING');
  assert.equal((await render(a, id)).body.url, `https://crm.example.test/x?call=${id}&q=`);
  view.allowed = true;
  await save(a, 5, TEMPLATE, 'RINGING');

  // a value that tries to change the URL is only encoded
  await owner.queue.update({
    where: { id: (await owner.queue.findFirstOrThrow({ where: { tenantId: a.tenantId } })).id },
    data: { name: 'x/../@evil.test?#' },
  });
  const evil = (await render(a, id)).body.url as string;
  assert.equal(new URL(evil).origin, 'https://crm.example.test');
  assert.equal(new URL(evil).hash, '');

  // the CRM already pops when embed holds the lease
  await owner.agentWorkSessionLease.deleteMany({ where: { tenantId: a.tenantId } });
  const embedded = await lease(a, 'embedded');
  assert.deepEqual((await render(a, id)).body, { status: 'embedded' });
  await owner.agentWorkSessionLease.deleteMany({ where: { id: embedded.id } });
  await lease(a, 'dphone');
  assert.equal((await render(a, id)).body.status, 'open');

  // the state of the call decides, not the moment the app sends
  await save(a, 6, TEMPLATE, 'ANSWERED');
  const ringing = await interaction(a, { state: 'ASSIGNED' });
  assert.deepEqual((await render(a, ringing, 'ANSWERED')).body, { status: 'later' });
  const over = await interaction(a, { state: 'COMPLETED' });
  assert.deepEqual((await render(a, over, 'ANSWERED')).body, { status: 'ended' });
  await save(a, 7, TEMPLATE, 'RINGING');
  assert.equal((await render(a, ringing, 'RINGING')).body.status, 'open');
  assert.deepEqual((await render(a, over, 'RINGING')).body, { status: 'ended' });
  // a call transferred to someone else is no longer the Agent's
  await owner.$executeRaw`UPDATE interactions SET agent_id = ${a.users.other}::uuid WHERE id = ${ringing}::uuid`;
  assert.equal((await render(a, ringing, 'RINGING')).status, 404);

  // another Agent's call, an unknown call and another tenant's call are not found
  assert.equal((await render(a, id, 'ANSWERED', 'other')).status, 404);
  assert.equal((await render(a, randomUUID())).status, 404);
  await save(b, 0, TEMPLATE);
  assert.equal((await render(b, id)).status, 404);
  assert.equal(
    (
      await call(a, 'agent', 'POST', '/api/v1/workspace/agent/crm-screen-pop', {
        interactionId: 'x',
        moment: 'ANSWERED',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call(a, 'agent', 'POST', '/api/v1/workspace/agent/crm-screen-pop', {
        interactionId: id,
        moment: 'NOW',
      })
    ).status,
    400,
  );
});
