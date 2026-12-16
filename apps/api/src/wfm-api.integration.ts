import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaClient } from '@d-contact/db';
import {
  WfmAdherence,
  WfmForecasting,
  WfmIntraday,
  WfmPlanningGroups,
  WfmRta,
  WfmScheduling,
  WfmTimeOff,
} from '@d-contact/wfm';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import {
  WFM_ADHERENCE,
  WFM_FORECASTING,
  WFM_INTRADAY,
  WFM_PLANNING_GROUPS,
  WFM_RTA,
  WFM_SCHEDULING,
  WFM_TIME_OFF,
  WfmController,
  WfmForecastController,
  WfmIntradayController,
  WfmRtaController,
} from './wfm-api.js';

/** #1073 WFM W1 over HTTP: the real gateway guard decides the role, the real database enforces RLS. */

test('admins plan and publish; agents read only their own shifts; another tenant reaches nothing', async (context) => {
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
  const tenantId = randomUUID();
  const foreignTenantId = randomUUID();
  const people = {
    admin: { tenantId, userId: randomUUID(), role: 'ADMIN' as const, realm: 'admin' },
    supervisor: {
      tenantId,
      userId: randomUUID(),
      role: 'SUPERVISOR' as const,
      realm: 'supervisor',
    },
    agent: { tenantId, userId: randomUUID(), role: 'AGENT' as const, realm: 'agent' },
    mate: { tenantId, userId: randomUUID(), role: 'AGENT' as const, realm: 'agent' },
    foreign: {
      tenantId: foreignTenantId,
      userId: randomUUID(),
      role: 'ADMIN' as const,
      realm: 'admin',
    },
  };
  await owner.tenant.createMany({
    data: [tenantId, foreignTenantId].map((id) => ({
      id,
      name: `WFM ${id}`,
      slug: `wfm-${id}`,
      sipDomain: `${id}.wfm.test`,
    })),
  });
  await owner.user.createMany({
    data: Object.values(people).map((person) => ({
      id: person.userId,
      tenantId: person.tenantId,
      email: `${person.userId}@example.invalid`,
      displayName: `WFM ${person.realm}`,
      passwordHash: '!TEST_ONLY',
      role: person.role,
    })),
  });

  @Module({
    controllers: [WfmController],
    providers: [
      // the agent's view is "from now": pin the clock inside the planned week
      {
        provide: WFM_SCHEDULING,
        useValue: new WfmScheduling(application, () => new Date('2027-01-03T00:00:00Z')),
      },
      {
        provide: WFM_TIME_OFF,
        useValue: new WfmTimeOff(application, () => new Date('2027-01-03T00:00:00Z')),
      },
      {
        provide: WFM_ADHERENCE,
        useValue: new WfmAdherence(application, () => new Date('2027-01-05T06:00:00Z')),
      },
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: {
          verifyAccessToken: async (token: string) => {
            const person = people[token as keyof typeof people];
            if (!person) throw new Error('invalid token');
            return {
              sub: person.userId,
              tenant_id: person.tenantId,
              tenant_slug: `wfm-${person.tenantId}`,
              organization: { [`wfm-${person.tenantId}`]: { tenant_id: [person.tenantId] } },
              dc_user_id: person.userId,
              sid: `session-${person.userId}`,
              exp: 2_000_000_000,
              realm_access: { roles: [person.realm] },
            };
          },
        },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write() {} } },
      OidcGlobalGuard,
    ],
  })
  class WfmModule {}
  const app = await NestFactory.create(WfmModule, { logger: false });
  app.useGlobalGuards(app.get(OidcGlobalGuard));
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  context.after(async () => {
    await app.close();
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });

  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}/api/v1/wfm/${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };

  // planning is for admins only; nobody gets in without a token
  assert.equal((await call(null, 'GET', 'my-shifts')).status, 401);
  for (const token of ['agent', 'supervisor']) {
    assert.equal((await call(token, 'GET', 'sites')).status, 403, token);
    assert.equal((await call(token, 'POST', 'sites', { name: 'X', timezone: 'UTC' })).status, 403);
    assert.equal((await call(token, 'GET', 'schedules')).status, 403, token);
    assert.equal((await call(token, 'GET', 'agents')).status, 403, token);
  }

  const rules = await call('admin', 'POST', 'labor-rule-sets', {
    name: 'Thailand',
    rules: { maxHoursPerDay: 8, minRestBetweenShiftsHours: 11 },
  });
  assert.equal(rules.status, 201);
  const badZone = await call('admin', 'POST', 'sites', { name: 'HQ', timezone: '+07:00' });
  assert.deepEqual(
    [badZone.status, badZone.body.code, badZone.body.field],
    [400, 'INVALID_INPUT', 'timezone'],
  );
  const site = await call('admin', 'POST', 'sites', {
    name: 'HQ',
    timezone: 'Asia/Bangkok',
    laborRuleSetId: rules.body.id,
  });
  assert.equal(site.status, 201);
  const template = (startLocal: string, code: string) =>
    call('admin', 'POST', 'shift-templates', {
      siteId: site.body.id,
      code,
      name: code,
      startLocal,
      durationMin: 540,
      segments: [{ activity: 'LUNCH', offsetMin: 240, durationMin: 60 }],
    });
  const day = await template('09:00', 'D1');
  const night = await template('22:00', 'N');
  assert.deepEqual([day.status, night.status], [201, 201]);
  const listed = await call('admin', 'GET', `sites/${site.body.id}/shift-templates`);
  assert.deepEqual(
    listed.body.items.map((item: { code: string }) => item.code),
    ['D1', 'N'],
  );
  const agents = await call('admin', 'GET', 'agents');
  assert.deepEqual(
    agents.body.items.map((item: { userId: string }) => item.userId).sort(),
    [people.agent.userId, people.mate.userId, people.supervisor.userId].sort(),
  );

  const schedule = await call('admin', 'POST', 'schedules', {
    siteId: site.body.id,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  assert.equal(schedule.status, 201);
  const path = `schedules/${schedule.body.id}`;
  const draft = await call('admin', 'PUT', `${path}/assignments`, {
    changes: [
      { userId: people.agent.userId, dateLocal: '2027-01-04', templateId: night.body.id },
      { userId: people.agent.userId, dateLocal: '2027-01-05', templateId: day.body.id },
      { userId: people.mate.userId, dateLocal: '2027-01-05', templateId: day.body.id },
    ],
  });
  assert.equal(draft.status, 200);
  assert.equal(draft.body.violations.length, 1);

  // a broken rule stops the publish and says which
  const refused = await call('admin', 'POST', `${path}/publish`, {
    expectedVersion: draft.body.version,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'SCHEDULE_HAS_VIOLATIONS');
  assert.deepEqual(refused.body.violations[0], {
    code: 'MIN_REST_BETWEEN_SHIFTS',
    userId: people.agent.userId,
    dateLocal: '2027-01-05',
    limit: 11,
    actual: 2,
  });
  assert.deepEqual((await call('agent', 'GET', 'my-shifts')).body.items, []);

  const fixed = await call('admin', 'PUT', `${path}/assignments`, {
    changes: [{ userId: people.agent.userId, dateLocal: '2027-01-04', templateId: null }],
  });
  const stale = await call('admin', 'POST', `${path}/publish`, {
    expectedVersion: draft.body.version,
  });
  assert.deepEqual([stale.status, stale.body.code], [409, 'VERSION_CONFLICT']);
  const published = await call('admin', 'POST', `${path}/publish`, {
    expectedVersion: fixed.body.version,
  });
  assert.deepEqual([published.status, published.body.status], [200, 'PUBLISHED']);

  // each person sees their own shifts and nothing else
  const mine = await call('agent', 'GET', 'my-shifts');
  assert.equal(mine.status, 200);
  assert.deepEqual(
    mine.body.items.map((item: { dateLocal: string; startUtc: string; siteName: string }) => [
      item.dateLocal,
      item.startUtc,
      item.siteName,
    ]),
    [['2027-01-05', '2027-01-05T02:00:00.000Z', 'HQ']],
  );
  assert.equal((await call('mate', 'GET', 'my-shifts')).body.items.length, 1);
  assert.deepEqual((await call('supervisor', 'GET', 'my-shifts')).body.items, []);

  // an admin of another tenant sees none of it and cannot touch it
  assert.deepEqual((await call('foreign', 'GET', 'sites')).body.items, []);
  assert.deepEqual((await call('foreign', 'GET', 'schedules')).body.items, []);
  assert.equal((await call('foreign', 'GET', path)).status, 404);
  assert.equal(
    (await call('foreign', 'POST', `${path}/publish`, { expectedVersion: 3 })).status,
    404,
  );
  const foreignWrite = await call('foreign', 'PUT', `${path}/assignments`, {
    changes: [{ userId: people.agent.userId, dateLocal: '2027-01-06', templateId: day.body.id }],
  });
  assert.equal(foreignWrite.status, 404);
  assert.equal((await call('admin', 'GET', path)).body.assignments.length, 2);

  // #1080 time off over HTTP: agents ask, deciding is for supervisors (of a team) and admins
  const asked = await call('agent', 'POST', 'my-time-off', {
    typeCode: 'ANNUAL',
    startDate: '2027-01-06',
    endDate: '2027-01-06',
  });
  assert.equal(asked.status, 201);
  const badSpan = await call('agent', 'POST', 'my-time-off', {
    typeCode: 'ANNUAL',
    startDate: '2027-01-08',
    endDate: '2027-01-07',
  });
  assert.deepEqual(
    [badSpan.status, badSpan.body.code, badSpan.body.field],
    [400, 'INVALID_INPUT', 'endDate'],
  );
  assert.equal((await call('admin', 'POST', 'my-time-off', { typeCode: 'ANNUAL' })).status, 403);
  assert.equal((await call('agent', 'GET', 'time-off-requests')).status, 403);
  // a Supervisor without a team decides nothing: the database says so, not the token
  const teamless = await call('supervisor', 'GET', 'time-off-requests');
  assert.deepEqual([teamless.status, teamless.body.code], [403, 'FORBIDDEN']);
  assert.equal((await call('foreign', 'GET', 'time-off-requests')).body.items.length, 0);
  const decisions = await call('admin', 'GET', 'time-off-requests');
  assert.deepEqual(
    decisions.body.items.map((item: { id: string }) => item.id),
    [asked.body.id],
  );
  const approved = await call('admin', 'POST', `time-off-requests/${asked.body.id}/approve`, {
    expectedVersion: 1,
  });
  assert.deepEqual([approved.status, approved.body.status], [200, 'APPROVED']);
  assert.equal(
    (
      await call('foreign', 'POST', `time-off-requests/${asked.body.id}/reject`, {
        expectedVersion: 2,
      })
    ).status,
    404,
  );
  const ownRequests = await call('agent', 'GET', 'my-time-off');
  assert.deepEqual(
    ownRequests.body.items.map((item: { status: string }) => item.status),
    ['APPROVED'],
  );
  // #1080 adherence: everyone reads their own, settings are for admins
  const ownDays = await call('agent', 'GET', 'my-adherence');
  assert.deepEqual([ownDays.status, Array.isArray(ownDays.body.items)], [200, true]);
  assert.equal((await call('agent', 'GET', 'adherence')).status, 403);
  assert.equal((await call('supervisor', 'GET', 'adherence')).status, 403);
  assert.equal((await call('admin', 'GET', 'adherence?from=2027-01-01&to=2027-01-07')).status, 200);
  assert.equal((await call('supervisor', 'GET', 'adherence-settings')).status, 403);
  const settings = await call('admin', 'PUT', 'adherence-settings', {
    expectedVersion: null,
    graceSec: 120,
    exceptionMinSec: 600,
    reasonMap: [],
  });
  assert.deepEqual([settings.status, settings.body.graceSec], [200, 120]);
  // the agent's 6 January shift is not in this schedule, so publishing still works; the 5th stays clear
  assert.equal((await call('admin', 'GET', path)).body.timeOff.length, 1);
});

/** #1202 WFM W3 over HTTP: planning groups for admins, the live board for supervisors, admins and planners. */
test('planners and supervisors read the board; admins configure groups; publish history is recorded', async (context) => {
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
  const tenantId = randomUUID();
  const teamId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: `WFM ${tenantId}`,
      slug: `wfm-${tenantId}`,
      sipDomain: `${tenantId}.wfm.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Care' } });
  const people = {
    admin: { userId: randomUUID(), role: 'ADMIN' as const, realm: 'admin', teamId: null },
    supervisor: { userId: randomUUID(), role: 'SUPERVISOR' as const, realm: 'supervisor', teamId },
    // a planner is an ordinary user carrying the realm role
    planner: { userId: randomUUID(), role: 'AGENT' as const, realm: 'wfm_planner', teamId: null },
    agent: { userId: randomUUID(), role: 'AGENT' as const, realm: 'agent', teamId },
  };
  await owner.user.createMany({
    data: Object.values(people).map((person) => ({
      id: person.userId,
      tenantId,
      teamId: person.teamId,
      email: `${person.userId}@example.invalid`,
      displayName: `WFM ${person.realm}`,
      passwordHash: '!TEST_ONLY',
      role: person.role,
    })),
  });
  // Monday 4 January 2027, 11:00 Bangkok: two hours into the day shift
  const now = () => new Date('2027-01-04T04:00:00Z');
  const rta = new WfmRta(application, now);

  @Module({
    controllers: [WfmController, WfmRtaController],
    providers: [
      {
        provide: WFM_SCHEDULING,
        useValue: new WfmScheduling(application, () => new Date('2027-01-01T00:00:00Z')),
      },
      { provide: WFM_TIME_OFF, useValue: new WfmTimeOff(application, now) },
      { provide: WFM_ADHERENCE, useValue: new WfmAdherence(application, now) },
      { provide: WFM_PLANNING_GROUPS, useValue: new WfmPlanningGroups(application, now) },
      { provide: WFM_RTA, useValue: rta },
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: {
          verifyAccessToken: async (token: string) => {
            const person = people[token as keyof typeof people];
            if (!person) throw new Error('invalid token');
            return {
              sub: person.userId,
              tenant_id: tenantId,
              tenant_slug: `wfm-${tenantId}`,
              organization: { [`wfm-${tenantId}`]: { tenant_id: [tenantId] } },
              dc_user_id: person.userId,
              sid: `session-${person.userId}`,
              exp: 2_000_000_000,
              realm_access: { roles: [person.realm] },
            };
          },
        },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write() {} } },
      OidcGlobalGuard,
    ],
  })
  class WfmRtaModule {}
  const app = await NestFactory.create(WfmRtaModule, { logger: false });
  app.useGlobalGuards(app.get(OidcGlobalGuard));
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  context.after(async () => {
    await app.close();
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}/api/v1/wfm/${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };

  const site = await call('admin', 'POST', 'sites', { name: 'HQ', timezone: 'Asia/Bangkok' });
  const day = await call('admin', 'POST', 'shift-templates', {
    siteId: site.body.id,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 540,
    segments: [],
  });
  const schedule = await call('admin', 'POST', 'schedules', {
    siteId: site.body.id,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  const draft = await call('admin', 'PUT', `schedules/${schedule.body.id}/assignments`, {
    changes: [{ userId: people.agent.userId, dateLocal: '2027-01-04', templateId: day.body.id }],
  });
  const published = await call('admin', 'POST', `schedules/${schedule.body.id}/publish`, {
    expectedVersion: draft.body.version,
  });
  assert.equal(published.status, 200);
  // publish history: who, which version, how many shifts
  assert.equal(
    (await call('supervisor', 'GET', `schedules/${schedule.body.id}/publish-history`)).status,
    403,
  );
  const history = await call('planner', 'GET', `schedules/${schedule.body.id}/publish-history`);
  assert.equal(history.status, 200);
  assert.deepEqual(
    history.body.items.map(
      (item: { publishedByUserId: string; shiftCount: number; changedCount: number }) => [
        item.publishedByUserId,
        item.shiftCount,
        item.changedCount,
      ],
    ),
    [[people.admin.userId, 1, 1]],
  );

  // plan §3: a planner makes, fills and publishes a schedule of their own; the settings stay with admins
  for (const read of ['sites', `sites/${site.body.id}/shift-templates`, 'agents', 'schedules'])
    assert.equal((await call('planner', 'GET', read)).status, 200, read);
  const planned = await call('planner', 'POST', 'schedules', {
    siteId: site.body.id,
    name: 'Week 2',
    periodStart: '2027-01-11',
    periodEnd: '2027-01-17',
  });
  assert.equal(planned.status, 201);
  const plannedPath = `schedules/${planned.body.id}`;
  const plannedDraft = await call('planner', 'PUT', `${plannedPath}/assignments`, {
    changes: [{ userId: people.agent.userId, dateLocal: '2027-01-11', templateId: day.body.id }],
  });
  assert.equal(plannedDraft.status, 200);
  for (const token of ['agent', 'supervisor']) {
    assert.equal((await call(token, 'GET', plannedPath)).status, 403, token);
    assert.equal(
      (
        await call(token, 'POST', `${plannedPath}/publish`, {
          expectedVersion: plannedDraft.body.version,
        })
      ).status,
      403,
      token,
    );
  }
  const plannedPublish = await call('planner', 'POST', `${plannedPath}/publish`, {
    expectedVersion: plannedDraft.body.version,
  });
  assert.deepEqual([plannedPublish.status, plannedPublish.body.status], [200, 'PUBLISHED']);
  const plannedHistory = await call('planner', 'GET', `${plannedPath}/publish-history`);
  assert.equal(plannedHistory.body.items[0].publishedByUserId, people.planner.userId);
  for (const [method, path] of [
    ['POST', 'sites'],
    ['PATCH', `sites/${site.body.id}`],
    ['POST', 'shift-templates'],
    ['PATCH', `shift-templates/${day.body.id}`],
    ['POST', 'activity-types'],
    ['GET', 'labor-rule-sets'],
    ['POST', 'labor-rule-sets'],
    ['PUT', 'adherence-settings'],
    ['POST', 'planning-groups'],
  ] as const)
    assert.equal(
      (await call('planner', method, path, method === 'GET' ? undefined : {})).status,
      403,
      `${method} ${path}`,
    );

  // planning groups: admins configure, supervisors and planners read
  assert.equal((await call(null, 'GET', 'planning-groups')).status, 401);
  assert.equal((await call('agent', 'GET', 'planning-groups')).status, 403);
  const refused = await call('supervisor', 'POST', 'planning-groups', {
    siteId: site.body.id,
    name: 'X',
    color: '#000000',
  });
  assert.equal(refused.status, 403);
  const group = await call('admin', 'POST', 'planning-groups', {
    siteId: site.body.id,
    name: 'Billing',
    color: '#0f766e',
    defaultShrinkagePct: 25,
    chatConcurrency: 3,
  });
  assert.equal(group.status, 201);
  const badColor = await call('admin', 'PATCH', `planning-groups/${group.body.id}`, {
    expectedVersion: 1,
    color: 'teal',
  });
  assert.deepEqual([badColor.status, badColor.body.field], [400, 'color']);
  const member = await call('admin', 'POST', `planning-groups/${group.body.id}/members`, {
    userId: people.agent.userId,
    role: 'PRIMARY',
  });
  assert.equal(member.status, 201);
  const listed = await call('planner', 'GET', 'planning-groups');
  assert.deepEqual(
    listed.body.items.map((item: { name: string; memberCount: number }) => [
      item.name,
      item.memberCount,
    ]),
    [['Billing', 1]],
  );

  // activity types: a tenant's own type can change; a built-in cannot
  const custom = await call('admin', 'POST', 'activity-types', {
    code: 'COACH',
    name: 'Coaching',
    isPaid: true,
    category: 'NON_PRODUCTIVE',
    color: '#8b5cf6',
  });
  assert.equal(custom.status, 201);
  const changed = await call('admin', 'PATCH', 'activity-types/COACH', {
    expectedVersion: custom.body.version,
    name: 'Coaching 1:1',
    agentEditable: true,
  });
  assert.deepEqual(
    [changed.status, changed.body.name, changed.body.agentEditable],
    [200, 'Coaching 1:1', true],
  );
  const builtIn = await call('admin', 'PATCH', 'activity-types/LUNCH', {
    expectedVersion: 1,
    name: 'Meal',
  });
  assert.deepEqual([builtIn.status, builtIn.body.code], [409, 'ACTIVITY_TYPE_BUILT_IN']);

  // the live board: the service ticks, the API reads by role
  await rta.tickTenant(tenantId);
  assert.equal((await call('agent', 'GET', 'rta')).status, 403);
  for (const token of ['supervisor', 'admin', 'planner']) {
    const board = await call(token, 'GET', 'rta');
    assert.equal(board.status, 200, token);
    assert.deepEqual(
      board.body.rows.map((row: { userId: string; inAdherence: boolean }) => [
        row.userId,
        row.inAdherence,
      ]),
      [[people.agent.userId, false]],
      token,
    );
    assert.equal(board.body.summary.openAlerts, 1, token);
  }
  const alerts = await call('supervisor', 'GET', 'rta/alerts');
  assert.equal(alerts.body.items.length, 1);
  const acknowledged = await call(
    'supervisor',
    'POST',
    `rta/alerts/${alerts.body.items[0].id}/acknowledge`,
  );
  assert.deepEqual(
    [acknowledged.status, acknowledged.body.acknowledgedByUserId],
    [200, people.supervisor.userId],
  );
  const excused = await call('planner', 'POST', 'rta/exceptions', {
    userId: people.agent.userId,
    startUtc: '2027-01-04T09:00:00+07:00',
    endUtc: '2027-01-04T12:00:00+07:00',
    reason: 'Outage',
  });
  assert.deepEqual(
    [excused.status, excused.body.status, excused.body.source],
    [201, 'EXCUSED', 'MANUAL'],
  );
  const timeline = await call('supervisor', 'GET', `rta/users/${people.agent.userId}/timeline`);
  assert.deepEqual(
    [
      timeline.status,
      timeline.body.dateLocal,
      timeline.body.shifts.length,
      timeline.body.exceptions.length,
    ],
    [200, '2027-01-04', 1, 1],
  );
  assert.equal(
    (await call('agent', 'GET', `rta/users/${people.agent.userId}/timeline`)).status,
    403,
  );
});

test('#1222 planners and admins forecast; supervisors and agents cannot; history arrives as text/csv', async (context) => {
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
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: `WFM ${tenantId}`,
      slug: `wfm-${tenantId}`,
      sipDomain: `${tenantId}.wfm.test`,
    },
  });
  const people = {
    admin: { userId: randomUUID(), role: 'ADMIN' as const, realm: 'admin' },
    supervisor: { userId: randomUUID(), role: 'SUPERVISOR' as const, realm: 'supervisor' },
    planner: { userId: randomUUID(), role: 'AGENT' as const, realm: 'wfm_planner' },
    agent: { userId: randomUUID(), role: 'AGENT' as const, realm: 'agent' },
  };
  await owner.user.createMany({
    data: Object.values(people).map((person) => ({
      id: person.userId,
      tenantId,
      email: `${person.userId}@example.invalid`,
      displayName: `WFM ${person.realm}`,
      passwordHash: '!TEST_ONLY',
      role: person.role,
    })),
  });
  // Sunday 3 January 2027, noon Bangkok
  const now = () => new Date('2027-01-03T05:00:00Z');

  @Module({
    controllers: [WfmController, WfmRtaController, WfmForecastController, WfmIntradayController],
    providers: [
      { provide: WFM_SCHEDULING, useValue: new WfmScheduling(application, now) },
      { provide: WFM_TIME_OFF, useValue: new WfmTimeOff(application, now) },
      { provide: WFM_ADHERENCE, useValue: new WfmAdherence(application, now) },
      { provide: WFM_PLANNING_GROUPS, useValue: new WfmPlanningGroups(application, now) },
      { provide: WFM_RTA, useValue: new WfmRta(application, now) },
      { provide: WFM_FORECASTING, useValue: new WfmForecasting(application, now) },
      { provide: WFM_INTRADAY, useValue: new WfmIntraday(application, now) },
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: {
          verifyAccessToken: async (token: string) => {
            const person = people[token as keyof typeof people];
            if (!person) throw new Error('invalid token');
            return {
              sub: person.userId,
              tenant_id: tenantId,
              tenant_slug: `wfm-${tenantId}`,
              organization: { [`wfm-${tenantId}`]: { tenant_id: [tenantId] } },
              dc_user_id: person.userId,
              sid: `session-${person.userId}`,
              exp: 2_000_000_000,
              realm_access: { roles: [person.realm] },
            };
          },
        },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write() {} } },
      OidcGlobalGuard,
    ],
  })
  class WfmForecastModule {}
  // the same options as the API: rawBody on, so only JSON and form bodies are parsed by Nest
  const app = await NestFactory.create(WfmForecastModule, { logger: false, rawBody: true });
  app.useGlobalGuards(app.get(OidcGlobalGuard));
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  context.after(async () => {
    await app.close();
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  const call = async (
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
    contentType = 'application/json',
  ) => {
    const response = await fetch(`${baseUrl}/api/v1/wfm/${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': contentType }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };

  const site = await call('admin', 'POST', 'sites', { name: 'HQ', timezone: 'Asia/Bangkok' });
  const group = await call('admin', 'POST', 'planning-groups', {
    siteId: site.body.id,
    name: 'Care',
    color: '#336699',
  });
  assert.equal(group.status, 201);

  const csv =
    'interval_start,channel,offered,handled,abandoned,aht_sec\n2026-12-28 09:00,VOICE,40,40,0,180\n';
  assert.equal(
    (await call('supervisor', 'POST', `history-imports?groupId=${group.body.id}`, csv, 'text/csv'))
      .status,
    403,
  );
  const imported = await call(
    'planner',
    'POST',
    `history-imports?groupId=${group.body.id}`,
    csv,
    'text/csv',
  );
  assert.equal(imported.status, 201);
  assert.equal(imported.body.acceptedCount, 1);
  const wrongType = await call('planner', 'POST', `history-imports?groupId=${group.body.id}`, {
    csv,
  });
  assert.deepEqual(
    [wrongType.status, wrongType.body.code, wrongType.body.field],
    [400, 'HISTORY_FILE_INVALID', 'contentType'],
  );

  assert.equal((await call('agent', 'GET', 'forecasts')).status, 403);
  assert.equal((await call('supervisor', 'GET', 'forecasts')).status, 403);
  const created = await call('planner', 'POST', 'forecasts', {
    groupId: group.body.id,
    name: 'January',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.forecast.historyDays, 1);
  const requirements = await call(
    'admin',
    'GET',
    `forecasts/${created.body.forecast.id}/requirements`,
  );
  assert.equal(requirements.status, 200);
  const nine = requirements.body.items.find(
    (row: { intervalStart: string }) => row.intervalStart === '2027-01-04T02:00:00.000Z',
  );
  const accuracyPath = `forecasts/${created.body.forecast.id}/accuracy`;
  const accuracy = await call('planner', 'GET', accuracyPath);
  assert.equal(accuracy.status, 200);
  assert.deepEqual([accuracy.body.passedEnd, accuracy.body.channels], [null, []]);
  assert.equal((await call('supervisor', 'GET', accuracyPath)).status, 403);
  assert.equal((await call('agent', 'GET', accuracyPath)).status, 403);
  // 40 calls of 180 s = 8 erlangs
  assert.equal(nine.workloadErlangs, 8);
  assert.ok(nine.onFloor > 8);

  const special = await call('planner', 'POST', 'special-days', {
    dateLocal: '2027-01-05',
    name: 'Holiday',
  });
  assert.equal(special.status, 201);
  const removed = await call('planner', 'DELETE', `special-days/${special.body.id}`, {
    expectedVersion: 1,
  });
  assert.equal(removed.status, 200);
  const stale = await call('planner', 'POST', `forecasts/${created.body.forecast.id}/status`, {
    expectedVersion: 99,
    status: 'IN_USE',
  });
  assert.deepEqual([stale.status, stale.body.code], [409, 'VERSION_CONFLICT']);

  const schedule = await call('admin', 'POST', 'schedules', {
    siteId: group.body.siteId,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  assert.equal(schedule.status, 201);
  const staffing = await call('planner', 'GET', `schedules/${schedule.body.id}/staffing`);
  assert.equal(staffing.status, 200);
  assert.equal(staffing.body.days.length, 7);
  assert.equal(
    (await call('supervisor', 'GET', `schedules/${schedule.body.id}/staffing`)).status,
    403,
  );

  // #1278 today: an Admin and a planner read every group; a Supervisor without a team and an Agent are refused
  const todayPath = `intraday?groupId=${group.body.id}`;
  for (const reader of ['admin', 'planner']) {
    const groups = await call(reader, 'GET', 'intraday/groups');
    assert.equal(groups.status, 200);
    assert.deepEqual(
      groups.body.items.map((item: { id: string }) => item.id),
      [group.body.id],
    );
    const today = await call(reader, 'GET', todayPath);
    assert.equal(today.status, 200);
    assert.deepEqual([today.body.dateLocal, today.body.channels], ['2027-01-03', []]);
  }
  for (const refused of ['supervisor', 'agent']) {
    assert.equal((await call(refused, 'GET', 'intraday/groups')).status, 403);
    assert.equal((await call(refused, 'GET', todayPath)).status, 403);
  }
  assert.equal((await call(null, 'GET', todayPath)).status, 401);
  const unknown = await call('admin', 'GET', `intraday?groupId=${randomUUID()}`);
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'PLANNING_GROUP_NOT_FOUND']);
  assert.equal((await call('admin', 'GET', 'intraday?groupId=x')).status, 400);
});
