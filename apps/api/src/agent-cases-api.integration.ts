/**
 * #956 — the Agent cases controller on a separate database (e.g. dcontact_956) with an application role that does not bypass RLS
 * set DATABASE_URL (owner) and APPLICATION_DATABASE_URL before running; never run on the shared dcontact database
 *
 * customer authorization by a real segment scope is tested in customer-360 already; here we test that the controller
 * fills in the customer name only when the permission checker says it is visible, and a real checker without a grant must not see it (fail closed)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@d-contact/db';
import {
  AgentCasesController,
  TeamCasesController,
  type CaseCustomerAccess,
} from './agent-cases-api.js';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';

const APPLICATION_DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';

async function setup(t: TestContext) {
  const owner = new PrismaClient();
  const application = new PrismaClient({ datasources: { db: { url: APPLICATION_DATABASE_URL } } });
  const tenantId = randomUUID();
  const suffix = tenantId.slice(0, 8);
  const teamId = randomUUID();
  const otherTeamId = randomUUID();
  const agentId = randomUUID();
  const teammateId = randomUUID();
  const outsiderId = randomUUID();
  const contactId = randomUUID();
  const workId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: `#956 api ${suffix}`,
      slug: `cases-api-956-${suffix}`,
      sipDomain: `${suffix}.cases-api-956.test`,
    },
  });
  await owner.team.createMany({
    data: [
      { id: teamId, tenantId, name: 'Retail Support' },
      { id: otherTeamId, tenantId, name: 'Sales' },
    ],
  });
  const user = (
    id: string,
    name: string,
    team: string | null,
    role: 'AGENT' | 'SUPERVISOR' | 'ADMIN' = 'AGENT',
    isActive = true,
  ) => ({
    id,
    tenantId,
    email: `${id.slice(0, 8)}@cases-api-956.test`,
    passwordHash: 'not-used',
    displayName: name,
    role,
    teamId: team,
    isActive,
  });
  // #1075: oversight viewers
  const adminId = randomUUID();
  const supervisorId = randomUUID();
  const otherSupervisorId = randomUUID();
  const teamlessSupervisorId = randomUUID();
  const closedAdminId = randomUUID();
  await owner.user.createMany({
    data: [
      user(agentId, 'Somying Jaidee', teamId),
      user(teammateId, 'Pakorn Srisuk', teamId),
      user(outsiderId, 'Other team member', otherTeamId),
      user(adminId, 'Tenant admin', null, 'ADMIN'),
      user(supervisorId, 'Retail supervisor', teamId, 'SUPERVISOR'),
      user(otherSupervisorId, 'Sales supervisor', otherTeamId, 'SUPERVISOR'),
      user(teamlessSupervisorId, 'Teamless supervisor', null, 'SUPERVISOR'),
      user(closedAdminId, 'Closed admin', null, 'ADMIN', false),
    ],
  });
  await owner.contact.create({
    data: { id: contactId, tenantId, displayName: 'Khun Pa Chanpen', company: 'Siam Retail' },
  });
  await owner.interaction.create({
    data: {
      id: workId,
      tenantId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
      agentId,
      contactId,
    },
  });
  t.after(async () => {
    await owner.commandReceipt.deleteMany({ where: { tenantId } });
    await owner.csCaseActivity.deleteMany({ where: { tenantId } });
    await owner.csCase.deleteMany({ where: { tenantId } });
    await owner.interaction.deleteMany({ where: { tenantId } });
    await owner.contact.deleteMany({ where: { tenantId } });
    await owner.user.deleteMany({ where: { tenantId } });
    await owner.team.deleteMany({ where: { tenantId } });
    await owner.tenant.deleteMany({ where: { id: tenantId } });
    await owner.$disconnect();
    await application.$disconnect();
  });
  const request = (userId: string) =>
    ({
      gatewayIdentity: { tenantId, userId, roles: ['agent'] },
      correlationId: 'corr-956',
    }) as unknown as AuthenticatedGatewayRequest;
  const controller = (access?: CaseCustomerAccess) => new AgentCasesController(application, access);
  const oversight = () => new TeamCasesController(application);
  return {
    owner,
    tenantId,
    agentId,
    teammateId,
    outsiderId,
    contactId,
    workId,
    request,
    controller,
    oversight,
    adminId,
    supervisorId,
    otherSupervisorId,
    teamlessSupervisorId,
    closedAdminId,
  };
}

const allowAll: CaseCustomerAccess = async () => true;
const denyAll: CaseCustomerAccess = async () => false;

async function httpError(work: Promise<unknown>, status: number, code: string) {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof HttpException, String(error));
    assert.equal(error.getStatus(), status);
    assert.equal((error.getResponse() as { code?: string }).code, code);
    assert.equal((error.getResponse() as { correlationId?: string }).correlationId, 'corr-956');
    return true;
  });
}

test('open a case via HTTP and the detail has the person names, team name and customer when the team can see the customer', async (t) => {
  const f = await setup(t);
  const api = f.controller(allowAll);
  const opened = await api.open(f.request(f.agentId), {
    commandId: randomUUID(),
    interactionId: f.workId,
    subject: 'Machine X200 is broken',
    note: 'Waiting for warehouse confirmation',
    assigneeUserId: f.teammateId,
  });

  const detail = await api.detail(f.request(f.agentId), opened.caseId);
  assert.equal(detail.teamName, 'Retail Support');
  assert.deepEqual(detail.customer, { displayName: 'Khun Pa Chanpen', company: 'Siam Retail' });
  assert.equal(detail.case.contactDisplayName, 'Khun Pa Chanpen');
  assert.equal(detail.people[f.agentId], 'Somying Jaidee');
  assert.equal(detail.people[f.teammateId], 'Pakorn Srisuk');

  const page = await api.list(f.request(f.teammateId), undefined, '1', undefined, undefined);
  assert.deepEqual(
    page.items.map((item) => [item.id, item.contactDisplayName]),
    [[opened.caseId, 'Khun Pa Chanpen']],
  );
  assert.equal(page.people[f.teammateId], 'Pakorn Srisuk');
  assert.equal(page.nextCursor, null);
});

test('a team that cannot see the customer: no name or company is sent out, but the case can still be opened', async (t) => {
  const f = await setup(t);
  const opened = await f.controller(allowAll).open(f.request(f.agentId), {
    commandId: randomUUID(),
    interactionId: f.workId,
    subject: 'Refund follow-up',
    note: 'Note',
  });
  const api = f.controller(denyAll);
  const detail = await api.detail(f.request(f.agentId), opened.caseId);
  assert.equal(detail.customer, null);
  assert.equal('contactDisplayName' in detail.case, false);
  const page = await api.list(f.request(f.agentId), undefined, undefined, undefined, undefined);
  assert.equal('contactDisplayName' in page.items[0]!, false);
  assert.ok(!JSON.stringify({ detail, page }).includes('Chanpen'));
});

test('the real Customer 360 permission checker without a segment grant must not see the customer (fail closed)', async (t) => {
  const f = await setup(t);
  const opened = await f.controller(allowAll).open(f.request(f.agentId), {
    commandId: randomUUID(),
    interactionId: f.workId,
    subject: 'Refund follow-up',
    note: 'Note',
  });
  const detail = await f.controller().detail(f.request(f.agentId), opened.caseId);
  assert.equal(detail.customer, null);
});

test('Cases errors become an HTTP status with a code and correlationId', async (t) => {
  const f = await setup(t);
  const api = f.controller(denyAll);
  const opened = await api.open(f.request(f.agentId), {
    commandId: randomUUID(),
    interactionId: f.workId,
    subject: 'Test matter',
    note: 'Note',
  });

  await httpError(api.detail(f.request(f.outsiderId), opened.caseId), 404, 'CASE_NOT_FOUND');
  await httpError(
    api.addNote(f.request(f.agentId), opened.caseId, {
      commandId: randomUUID(),
      expectedVersion: 9,
      note: 'Nested',
    }),
    409,
    'VERSION_CONFLICT',
  );
  await httpError(
    api.assign(f.request(f.agentId), opened.caseId, {
      commandId: randomUUID(),
      expectedVersion: 1,
      assigneeUserId: f.outsiderId,
    }),
    400,
    'ASSIGNEE_NOT_IN_TEAM',
  );
  await httpError(
    api.list(f.request(f.agentId), 'PENDING', undefined, undefined, undefined),
    400,
    'INVALID_INPUT',
  );
  await httpError(api.open(f.request(f.agentId), null), 400, 'INVALID_INPUT');
  await httpError(
    api.list(f.request(randomUUID()), undefined, undefined, undefined, undefined),
    403,
    'AGENT_REQUIRED',
  );

  const noted = await api.addNote(f.request(f.agentId), opened.caseId, {
    commandId: randomUUID(),
    expectedVersion: 1,
    note: 'Called to follow up',
  });
  assert.equal(noted.version, 2);
  assert.deepEqual(
    (await api.teamAgents(f.request(f.agentId))).items.map((item) => item.displayName).sort(),
    ['Pakorn Srisuk', 'Somying Jaidee'].sort(),
  );
});

test('the customer permission check fails (e.g. a DB error): the case still opens and there is no customer data in the response', async (t) => {
  const f = await setup(t);
  const opened = await f.controller(allowAll).open(f.request(f.agentId), {
    commandId: randomUUID(),
    interactionId: f.workId,
    subject: 'Refund follow-up',
    note: 'Note',
  });
  const failing: CaseCustomerAccess = async () => {
    throw new Error('statement timeout');
  };
  const api = f.controller(failing);
  const detail = await api.detail(f.request(f.agentId), opened.caseId);
  assert.equal(detail.customer, null);
  assert.equal(detail.case.activities.length, 3);
  const page = await api.list(f.request(f.agentId), undefined, undefined, undefined, undefined);
  assert.equal(page.items.length, 1);
  assert.equal('contactDisplayName' in page.items[0]!, false);
});

test('#1075 oversight: Admin opens a case of any team, a Supervisor only of their own team, read-only and without customer data', async (t) => {
  const f = await setup(t);
  const opened = await f.controller(allowAll).open(f.request(f.agentId), {
    commandId: randomUUID(),
    interactionId: f.workId,
    subject: 'Machine X200 is broken',
    note: 'Waiting for warehouse confirmation',
  });
  const oversight = f.oversight();

  const forAdmin = await oversight.detail(f.request(f.adminId), opened.caseId);
  assert.equal(forAdmin.case.id, opened.caseId);
  assert.equal(forAdmin.case.subject, 'Machine X200 is broken');
  assert.equal(forAdmin.teamName, 'Retail Support');
  assert.equal(forAdmin.customer, null);
  assert.equal('contactDisplayName' in forAdmin.case, false);
  assert.equal(forAdmin.people[f.agentId], 'Somying Jaidee');
  assert.ok(forAdmin.case.activities.some((activity) => activity.kind === 'NOTE'));

  const forSupervisor = await oversight.detail(f.request(f.supervisorId), opened.caseId);
  assert.equal(forSupervisor.case.id, opened.caseId);

  // outside the scope looks the same as a case that does not exist
  await httpError(
    oversight.detail(f.request(f.otherSupervisorId), opened.caseId),
    404,
    'CASE_NOT_FOUND',
  );
  await httpError(oversight.detail(f.request(f.adminId), randomUUID()), 404, 'CASE_NOT_FOUND');
  await httpError(
    oversight.detail(f.request(f.teamlessSupervisorId), opened.caseId),
    403,
    'TEAM_REQUIRED',
  );
  await httpError(
    oversight.detail(f.request(f.closedAdminId), opened.caseId),
    403,
    'OVERSIGHT_REQUIRED',
  );
  // an Admin of another tenant cannot see it either, and cannot tell it exists
  const foreignTenantId = randomUUID();
  const foreignAdminId = randomUUID();
  await f.owner.tenant.create({
    data: {
      id: foreignTenantId,
      name: `#1075 foreign ${foreignTenantId.slice(0, 8)}`,
      slug: `cases-1075-${foreignTenantId.slice(0, 8)}`,
      sipDomain: `${foreignTenantId.slice(0, 8)}.cases-1075.test`,
    },
  });
  t.after(async () => {
    await f.owner.user.deleteMany({ where: { tenantId: foreignTenantId } });
    await f.owner.tenant.deleteMany({ where: { id: foreignTenantId } });
  });
  await f.owner.user.create({
    data: {
      id: foreignAdminId,
      tenantId: foreignTenantId,
      email: `${foreignAdminId.slice(0, 8)}@cases-1075.test`,
      passwordHash: 'not-used',
      displayName: 'Foreign admin',
      role: 'ADMIN',
    },
  });
  await httpError(
    oversight.detail(
      {
        gatewayIdentity: { tenantId: foreignTenantId, userId: foreignAdminId, roles: ['admin'] },
        correlationId: 'corr-956',
      } as unknown as AuthenticatedGatewayRequest,
      opened.caseId,
    ),
    404,
    'CASE_NOT_FOUND',
  );
  // an Agent is not an oversight viewer, even in the case's team
  await httpError(oversight.detail(f.request(f.agentId), opened.caseId), 403, 'OVERSIGHT_REQUIRED');
});
