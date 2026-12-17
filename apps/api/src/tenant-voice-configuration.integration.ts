import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { Module } from '@nestjs/common';
import { NestFactory, APP_GUARD } from '@nestjs/core';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { BusinessHoursSettings } from './business-hours-settings.js';
import { TenantVoiceCatalogController, TENANT_VOICE_DATABASE } from './tenant-voice-catalog-api.js';
import {
  OidcGlobalGuard,
  OIDC_ACCESS_TOKEN_VERIFIER,
  GATEWAY_DIAGNOSTICS,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
interface Payload {
  id: string;
  code: string;
  configRevision: number;
  name: string;
  isActive: boolean;
  recordingEnabled: boolean;
  recordingPauseEnabled: boolean;
  transcription: { mode: string; language: string; ready?: boolean };
  field?: string;
  nextCursor: string;
  result: unknown;
  items: { id: string; teamId: string; email?: unknown }[];
  candidates: { userId: string; available: boolean; eligible: boolean }[];
  managedRouting: { ready: boolean; reasons: string[] };
  ready: boolean;
  distribution: Record<string, unknown>;
  hours: Record<string, unknown> | null;
  transfers?: Record<string, unknown> | null;
  policy: {
    version: number;
    offerTimeoutSec: number;
    maxTotalPreanswerSec: number;
    terminalAction: string;
  };
  terminal: { teardownState: string | null } | null;
}
type TestResponse = Omit<Response, 'json'> & { json(): Promise<Payload> };

const tunedDistribution = {
  offerTimeoutSec: 15,
  noAnswerRestSec: 30,
  maxWaitSec: 45,
  limitAction: 'HANGUP',
  overflowQueueId: null,
  routingStrategy: 'ROUND_ROBIN',
  priority: 3,
  slaThresholdSec: 30,
  slaTargetPct: 90,
};

test('B4 authenticated HTTP/PostgreSQL: atomic config, receipts, scoped projections and NOWAIT legacy closure', async (context) => {
  const owner = new PrismaClient();
  const db = new PrismaClient({
    datasources: {
      db: {
        url:
          process.env.APPLICATION_DATABASE_URL ??
          'postgresql://dcontact_app:dcontact_app@127.0.0.1:15438/dcontact?schema=public',
      },
    },
  });
  const tenantId = randomUUID(),
    teamId = randomUUID(),
    otherTeam = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'B4 integration',
      slug: `b4-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  for (const id of [teamId, otherTeam])
    await owner.team.create({ data: { id, tenantId, name: id } });
  const admin = randomUUID(),
    supervisor = randomUUID(),
    agent = randomUUID(),
    pending = randomUUID(),
    outsider = randomUUID();
  for (const [id, role, team, isActive] of [
    [admin, 'ADMIN', teamId, true],
    [supervisor, 'SUPERVISOR', teamId, true],
    [agent, 'AGENT', teamId, true],
    [pending, 'AGENT', teamId, false],
    [outsider, 'AGENT', otherTeam, true],
  ] as const) {
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId: team,
        keycloakId: id,
        role,
        email: `${id}@b4.test`,
        displayName: id,
        passwordHash: '!keycloak-managed',
        isActive,
        extension: role === 'AGENT' ? String(4000 + [agent, pending, outsider].indexOf(id)) : null,
      },
    });
    if (role !== 'AGENT')
      await owner.$executeRaw`INSERT INTO tenant_voice_identity_bindings(tenant_id,user_id,issuer,subject_id,client_id,tenant_slug,organization_id,identity_class,source_kind,evidence_ref,evidence_digest,verified_by_operator_subject,verified_at,revision,is_active) VALUES(${tenantId}::uuid,${id}::uuid,'https://b4.test/realms/dcontact',${id},'dcontact-console',${`b4-${tenantId}`},${tenantId}::uuid,'TENANT_USER','BOOTSTRAP_MANIFEST','sandbox',${'a'.repeat(64)},'sandbox',now(),1,true)`;
  }
  await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason) VALUES(${tenantId}::uuid,1,'UAT_EXPLICIT',30,20,20,20,'sandbox',now(),'B4','sandbox')`;
  const operationId = randomUUID(),
    commandId = randomUUID();
  await owner.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT INTO voice_config_commands(tenant_id,command_id,actor_user_id,action,resource_id,payload_digest,command_kind) VALUES(${tenantId}::uuid,${commandId}::uuid,${admin}::uuid,'CREATE_TENANT_USER',${pending}::uuid,${'b'.repeat(64)},'PEOPLE_CREATE')`;
    await tx.$executeRaw`INSERT INTO tenant_people_operations(tenant_id,id,command_id,actor_user_id,target_user_id,action,payload_digest,request_payload,correlation_id,state) VALUES(${tenantId}::uuid,${operationId}::uuid,${commandId}::uuid,${admin}::uuid,${pending}::uuid,'CREATE_TENANT_USER',${'b'.repeat(64)},'{}',${randomUUID()}::uuid,'SUCCEEDED')`;
    await tx.$executeRaw`INSERT INTO tenant_user_lifecycles(tenant_id,user_id,operation_id,creation_role,creation_team_id,account_state) VALUES(${tenantId}::uuid,${pending}::uuid,${operationId}::uuid,'AGENT',${teamId}::uuid,'PENDING_ACTIVATION')`;
    await tx.$executeRaw`INSERT INTO voice_config_command_receipts(tenant_id,command_id,result_summary) VALUES(${tenantId}::uuid,${commandId}::uuid,'{}')`;
  });
  @Module({
    controllers: [TenantVoiceCatalogController],
    providers: [
      { provide: TENANT_VOICE_DATABASE, useValue: db },
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: {
          verifyAccessToken: async (token: string) => {
            const id = token === 'admin' ? admin : token === 'supervisor' ? supervisor : agent;
            return {
              iss: 'https://b4.test/realms/dcontact',
              sub: id,
              azp: 'dcontact-console',
              tenant_id: tenantId,
              tenant_slug: `b4-${tenantId}`,
              organization: { [`b4-${tenantId}`]: { tenant_id: [tenantId] } },
              dc_user_id: id,
              sid: `session-${id}`,
              exp: 2_000_000_000,
              realm_access: { roles: [token] },
            };
          },
        },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
      { provide: APP_GUARD, useClass: OidcGlobalGuard },
    ],
  })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  context.after(async () => {
    await app.close();
    await db.$disconnect();
    await owner.$disconnect();
  });
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1/tenant-voice`;
  const request = (path: string, method = 'GET', body?: unknown, token = 'admin') =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }) as Promise<TestResponse>;
  const envelope = (expectedRevision = 1) => ({
    commandId: randomUUID(),
    expectedRevision,
    reasonCode: 'CONFIG_CHANGE',
    reason: 'Prepare a test team',
  });
  const create = async (kind: 'queues' | 'skills', team = teamId) => {
    const result = await request(`/${kind}`, 'POST', {
      commandId: randomUUID(),
      name: randomUUID(),
      teamId: team,
      ...(kind === 'skills' ? { code: `S${randomUUID().replaceAll('-', '').toUpperCase()}` } : {}),
    });
    assert.equal(result.status, 201, await result.clone().text());
    return result.json() as Promise<{ id: string }>;
  };
  const queue = await create('queues'),
    skill = await create('skills'),
    foreignSkill = await create('skills', otherTeam);
  await context.test(
    'set replacement, committed replay, stale and mismatch preserve state',
    async () => {
      const command = { ...envelope(), items: [{ skillId: skill.id, minLevel: 3 }] };
      const result = await request(`/queues/${queue.id}/required-skills`, 'PUT', command);
      assert.equal(result.status, 200, await result.clone().text());
      const committed = await result.json();
      assert.equal(committed.configRevision, 2);
      assert.deepEqual(
        await (await request(`/queues/${queue.id}/required-skills`, 'PUT', command)).json(),
        committed,
      );
      const changed = await request(`/queues/${queue.id}/required-skills`, 'PUT', {
        ...command,
        items: [],
      });
      assert.equal((await changed.json()).code, 'COMMAND_PAYLOAD_MISMATCH');
      const stale = await request(`/queues/${queue.id}/required-skills`, 'PUT', {
        ...envelope(),
        items: [],
      });
      assert.equal((await stale.json()).code, 'REVISION_CONFLICT');
      const invalid = await request(`/queues/${queue.id}/required-skills`, 'PUT', {
        ...envelope(2),
        items: [{ skillId: foreignSkill.id, minLevel: 1 }],
      });
      assert.equal((await invalid.json()).code, 'REFERENCE_SCOPE_MISMATCH');
      assert.deepEqual(
        await (await request(`/queues/${queue.id}/required-skills`)).json(),
        committed,
      );
      const recovery = await (await request(`/commands/${command.commandId}`)).json();
      assert.deepEqual(recovery.result, committed);
      const audits = await owner.$queryRaw<
        { count: bigint }[]
      >`SELECT count(*) FROM voice_config_audit WHERE tenant_id=${tenantId}::uuid AND command_id=${command.commandId}::uuid AND outcome='SUCCEEDED'`;
      assert.equal(Number(audits[0].count), 1);
    },
  );
  await context.test(
    'assignment levels, pending activation and Supervisor projection',
    async () => {
      for (const id of [agent, pending]) {
        const result = await request(`/people/users/${id}/skills`, 'PUT', {
          ...envelope(),
          items: [{ skillId: skill.id, level: id === agent ? 3 : 5 }],
        });
        assert.equal(result.status, 200, await result.clone().text());
      }
      await owner.agentStateLog.create({ data: { tenantId, userId: agent, state: 'AVAILABLE' } });
      await owner.agentStateLog.create({ data: { tenantId, userId: pending, state: 'AVAILABLE' } });
      const eligibility = await (await request(`/eligibility?queueId=${queue.id}`)).json();
      assert.equal(
        eligibility.candidates.find((item: { userId: string }) => item.userId === agent)?.available,
        true,
      );
      assert.equal(
        eligibility.candidates.find((item: { userId: string }) => item.userId === pending)
          ?.eligible,
        false,
      );
      const roster = await (await request('/people/roster', 'GET', undefined, 'supervisor')).json();
      assert.ok(
        roster.items.every(
          (item: { teamId: string; email?: unknown }) =>
            item.teamId === teamId && item.email === undefined,
        ),
      );
      assert.equal(
        (await request(`/people/users/${outsider}/skills`, 'GET', undefined, 'supervisor')).status,
        404,
      );
      assert.equal(
        (
          await request(
            `/people/users/${agent}/skills`,
            'PUT',
            { ...envelope(2), items: [] },
            'supervisor',
          )
        ).status,
        403,
      );
      const page = await (
        await request('/people/roster?limit=1', 'GET', undefined, 'supervisor')
      ).json();
      assert.ok(page.nextCursor);
      assert.equal(
        (
          await request(
            `/people/roster?limit=1&cursor=${page.nextCursor}`,
            'GET',
            undefined,
            'admin',
          )
        ).status,
        400,
      );
      await owner.user.update({ where: { id: supervisor }, data: { teamId: otherTeam } });
      assert.equal(
        (
          await request(
            `/people/roster?limit=1&cursor=${page.nextCursor}`,
            'GET',
            undefined,
            'supervisor',
          )
        ).status,
        400,
      );
      await owner.user.update({ where: { id: supervisor }, data: { teamId } });
    },
  );
  await context.test(
    'inactive reserved binding and queue edit persist; activation fails closed',
    async () => {
      const destinationId = randomUUID();
      await owner.voiceDestination.create({
        data: {
          id: destinationId,
          tenantId,
          destination: '4500',
          queueId: queue.id,
          isActive: false,
          voiceConfigVersion: 1,
        },
      });
      await owner.$executeRaw`UPDATE tenant_voice_provisioning_policies SET destination_pool=${JSON.stringify([{ destinationId }])}::jsonb,revision=revision+1 WHERE tenant_id=${tenantId}::uuid`;
      const result = await request(`/destinations/${destinationId}/binding`, 'PUT', {
        ...envelope(),
        queueId: queue.id,
        isActive: false,
      });
      assert.equal(result.status, 200, await result.clone().text());
      assert.equal((await result.json()).configRevision, 2);
      const nextQueue = await create('queues');
      for (const busyQueue of [queue.id, nextQueue.id]) {
        const busy = await owner.interaction.create({
          data: {
            tenantId,
            queueId: busyQueue,
            channel: 'VOICE',
            direction: 'INBOUND',
            state: 'QUEUED',
          },
        });
        const blocked = await request(`/destinations/${destinationId}/binding`, 'PUT', {
          ...envelope(2),
          queueId: nextQueue.id,
          isActive: false,
        });
        assert.equal((await blocked.json()).code, 'CONFIG_BUSY');
        await owner.interaction.update({ where: { id: busy.id }, data: { state: 'ABANDONED' } });
        const unchanged = await owner.voiceDestination.findUniqueOrThrow({
          where: { id: destinationId },
        });
        assert.equal(unchanged.configRevision, 2);
        assert.equal(unchanged.queueId, queue.id);
      }
      const active = await request(`/destinations/${destinationId}/binding`, 'PUT', {
        ...envelope(2),
        queueId: queue.id,
        isActive: true,
      });
      assert.equal((await active.json()).code, 'CAPABILITY_NOT_READY');
      const renamed = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(2),
        name: '  New   queue  ',
      });
      assert.equal(renamed.status, 200, await renamed.clone().text());
      assert.equal((await renamed.json()).name, 'New queue');
      const enabled = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(3),
        isActive: true,
      });
      assert.equal((await enabled.json()).code, 'CAPABILITY_NOT_READY');
    },
  );
  await context.test('AM2.1 an Admin sets how a queue distributes its calls', async () => {
    const own = await create('queues');
    const backup = await create('queues');
    const defaults = {
      offerTimeoutSec: 20,
      noAnswerRestSec: 0,
      maxWaitSec: 60,
      limitAction: 'HANGUP',
      overflowQueueId: null,
      routingStrategy: 'LONGEST_AVAILABLE_IDLE',
      priority: 0,
      slaThresholdSec: 20,
      slaTargetPct: 80,
      skillRelaxAfterSec: 0,
      skillRelaxBy: 1,
    };
    const read = async () => (await request(`/queues/${own.id}`)).json();
    assert.deepEqual((await read()).distribution, defaults);
    const distribution = {
      ...defaults,
      offerTimeoutSec: 15,
      noAnswerRestSec: 30,
      maxWaitSec: 45,
      limitAction: 'OVERFLOW_QUEUE',
      overflowQueueId: backup.id,
      routingStrategy: 'ROUND_ROBIN',
      priority: 3,
      slaThresholdSec: 30,
      slaTargetPct: 90,
      skillRelaxAfterSec: 25,
      skillRelaxBy: 2,
    };
    const patch = (body: object, revision = 1, token = 'admin') =>
      request(`/queues/${own.id}`, 'PATCH', { ...envelope(revision), distribution: body }, token);
    const codeOf = async (response: TestResponse) => (await response.json()).code;
    for (const wrong of [
      { offerTimeoutSec: 9 },
      { offerTimeoutSec: 61 },
      { offerTimeoutSec: 20.5 },
      { maxWaitSec: 181 },
      { offerTimeoutSec: 50, maxWaitSec: 45 },
      { noAnswerRestSec: 601 },
      { priority: 11 },
      { slaTargetPct: 0 },
      { skillRelaxAfterSec: 171 },
      { skillRelaxAfterSec: 45 },
      { skillRelaxBy: 5 },
      { skillRelaxBy: undefined },
      { routingStrategy: 'RANDOM' },
      { limitAction: 'VOICEMAIL' },
      { overflowQueueId: null },
      { overflowQueueId: own.id },
      { limitAction: 'HANGUP' },
      { extra: 1 },
    ])
      assert.equal(
        await codeOf(await patch({ ...distribution, ...wrong })),
        'VALIDATION_FAILED',
        JSON.stringify(wrong),
      );
    const legacy = await owner.queue.create({
      data: { tenantId, name: randomUUID(), teamId, channels: ['VOICE'] },
    });
    assert.equal(
      await codeOf(await patch({ ...distribution, overflowQueueId: legacy.id })),
      'VOICE_CONFIG_V1_REQUIRED',
    );
    assert.equal((await patch(distribution, 1, 'supervisor')).status, 403);
    assert.deepEqual((await read()).distribution, defaults);
    const saved = await patch(distribution);
    assert.equal(saved.status, 200, await saved.clone().text());
    const result = await saved.json();
    assert.equal(result.configRevision, 2);
    assert.deepEqual(result.distribution, distribution);
    assert.equal(result.policy.maxTotalPreanswerSec, 45);
    assert.deepEqual((await read()).distribution, distribution);
    assert.equal(await codeOf(await patch(defaults)), 'REVISION_CONFLICT');
    // a Console from before AM2.6 does not send the skill fields: what is stored stays
    const { skillRelaxAfterSec: _after, skillRelaxBy: _by, ...older } = distribution;
    // a wait that the stored relaxation would never reach
    assert.equal(await codeOf(await patch({ ...older, maxWaitSec: 20 }, 2)), 'VALIDATION_FAILED');
    assert.equal((await patch({ ...older, priority: 4 }, 2)).status, 200);
    assert.deepEqual((await read()).distribution, { ...distribution, priority: 4 });
    // an Agent two levels short gets its calls, but only after the wait
    const required = async (minLevel: number, revision: number) => {
      const saved = await request(`/queues/${own.id}/required-skills`, 'PUT', {
        ...envelope(revision),
        items: [{ skillId: skill.id, minLevel }],
      });
      assert.equal(saved.status, 200, await saved.clone().text());
      const { candidates } = await (await request(`/eligibility?queueId=${own.id}`)).json();
      return (
        candidates as { userId: string; eligible: boolean; eligibleAfterSec?: number }[]
      ).find((item) => item.userId === agent)!;
    };
    const { level } = await owner.agentSkill.findFirstOrThrow({
      where: { tenantId, userId: agent, skillId: skill.id },
    });
    await owner.agentSkill.updateMany({
      where: { tenantId, userId: agent, skillId: skill.id },
      data: { level: 2 },
    });
    const later = await required(4, 3);
    assert.equal(later.eligible, false);
    assert.equal(later.eligibleAfterSec, 25);
    assert.equal((await required(5, 4)).eligibleAfterSec, undefined);
    assert.equal((await required(2, 5)).eligible, true);
    // the next parts of this test expect the Agent as it was
    await request(`/queues/${own.id}/required-skills`, 'PUT', { ...envelope(6), items: [] });
    await owner.agentSkill.updateMany({
      where: { tenantId, userId: agent, skillId: skill.id },
      data: { level },
    });
    const audits = await owner.$queryRaw<{ keys: string[] }[]>`
      SELECT changed_keys AS keys FROM voice_config_audit WHERE tenant_id=${tenantId}::uuid
        AND resource_id=${own.id}::uuid AND action='QUEUE_UPDATE' AND outcome='SUCCEEDED'`;
    assert.deepEqual(audits, [{ keys: ['distribution'] }, { keys: ['distribution'] }]);
    // the app cannot write a policy outside such a command, whatever its SQL says
    await assert.rejects(
      withTenantDatabaseTransaction(
        db,
        tenantId,
        (tx) =>
          tx.$executeRaw`UPDATE voice_managed_queue_policies SET offer_timeout_sec=30 WHERE tenant_id=${tenantId}::uuid AND queue_id=${own.id}::uuid`,
      ),
      /VOICE_CONFIG_V1_REQUIRED/,
    );
  });
  await context.test('T6 an Admin sets where the calls of a queue may be transferred', async () => {
    const own = await create('queues');
    const night = await create('queues');
    const all = { queues: 'ALL', queueIds: [], agents: 'ALL', teamIds: [] };
    const listed = { queues: 'LISTED', queueIds: [night.id], agents: 'LISTED', teamIds: [teamId] };
    const read = async () => (await request(`/queues/${own.id}`)).json();
    const patch = (body: object, revision = 1, token = 'admin') =>
      request(`/queues/${own.id}`, 'PATCH', { ...envelope(revision), transfers: body }, token);
    const codeOf = async (response: TestResponse) => (await response.json()).code;
    // without transfer in the deployment there is nothing to set
    assert.equal('transfers' in (await read()), false);
    assert.equal(await codeOf(await patch(listed)), 'CAPABILITY_NOT_READY');
    const before = process.env.CALL_TRANSFER;
    process.env.CALL_TRANSFER = 'on';
    try {
      assert.deepEqual((await read()).transfers, all);
      const legacy = await owner.queue.create({
        data: { tenantId, name: randomUUID(), teamId, channels: ['VOICE'] },
      });
      const elsewhere = randomUUID();
      await owner.tenant.create({
        data: { id: elsewhere, name: 'Other', slug: elsewhere, sipDomain: `${elsewhere}.test` },
      });
      const foreign = await owner.team.create({ data: { tenantId: elsewhere, name: 'Other' } });
      for (const wrong of [
        { queues: 'SOME' },
        { agents: undefined },
        { queueIds: [] },
        { queueIds: ['billing'] },
        { queueIds: [own.id] },
        { queueIds: [randomUUID()] },
        { queueIds: [legacy.id] },
        { queues: 'ALL' },
        { agents: 'NONE' },
        { teamIds: [] },
        { teamIds: [foreign.id] },
        { extra: 1 },
      ])
        assert.equal(
          await codeOf(await patch({ ...listed, ...wrong })),
          'VALIDATION_FAILED',
          JSON.stringify(wrong),
        );
      assert.equal((await patch(listed, 1, 'supervisor')).status, 403);
      assert.deepEqual((await read()).transfers, all);
      const saved = await patch(listed);
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.deepEqual((await saved.json()).transfers, listed);
      // saving the rest of the queue keeps it
      const { hours } = await read();
      const other = await request(`/queues/${own.id}`, 'PATCH', { ...envelope(2), hours });
      assert.equal(other.status, 200);
      assert.deepEqual((await read()).transfers, listed);
      const none = { queues: 'NONE', queueIds: [], agents: 'NONE', teamIds: [] };
      assert.deepEqual((await (await patch(none, 3)).json()).transfers, none);
      // the database refuses what the API would have refused, also inside an Admin's command
      const direct = (queueIds: (string | null)[], teamIds: string[]) =>
        withTenantDatabaseTransaction(db, tenantId, async (tx) => {
          const commandId = randomUUID();
          await tx.voiceConfigCommand.create({
            data: {
              tenantId,
              commandId,
              actorUserId: admin,
              action: 'QUEUE_UPDATE',
              resourceId: own.id,
              payloadDigest: 'a'.repeat(64),
              expectedRevision: 4,
              commandKind: 'CONFIG_UPDATE',
            },
          });
          await tx.$executeRaw`SELECT set_config('app.voice_config_command',${commandId},true)`;
          await tx.$executeRaw`UPDATE voice_managed_queue_policies SET transfer_queues='LISTED',
            transfer_queue_ids=${queueIds}::uuid[],transfer_agents='LISTED',transfer_team_ids=${teamIds}::uuid[]
            WHERE tenant_id=${tenantId}::uuid AND queue_id=${own.id}::uuid`;
        });
      for (const [queueIds, teamIds] of [
        [[legacy.id], [teamId]],
        [[randomUUID()], [teamId]],
        [[night.id], [foreign.id]],
      ])
        await assert.rejects(direct(queueIds!, teamIds!), /REFERENCE_SCOPE_MISMATCH/);
      await assert.rejects(
        owner.$executeRaw`UPDATE voice_managed_queue_policies SET transfer_queues='LISTED',
          transfer_queue_ids=ARRAY[${night.id}::uuid,NULL] WHERE tenant_id=${tenantId}::uuid AND queue_id=${own.id}::uuid`,
        /transfer_queues_check/,
      );
    } finally {
      if (before === undefined) delete process.env.CALL_TRANSFER;
      else process.env.CALL_TRANSFER = before;
    }
  });
  await context.test('AM2.3 an Admin sets when a queue takes calls', async () => {
    const own = await create('queues');
    const night = await create('queues');
    const schedule = (status: 'ACTIVE' | 'DRAFT', tenant = tenantId) =>
      owner.businessHours.create({
        data: {
          id: randomUUID(),
          tenantId: tenant,
          name: randomUUID(),
          timezone: 'Asia/Bangkok',
          weekly: [{ day: 1, open: '09:00', close: '18:00' }],
          status,
        },
      });
    const office = await schedule('ACTIVE');
    const draft = await schedule('DRAFT');
    const always = { businessHoursId: null, closedAction: 'HANGUP', closedQueueId: null };
    const read = async () => (await request(`/queues/${own.id}`)).json();
    assert.deepEqual((await read()).hours, always);
    const hours = {
      businessHoursId: office.id,
      closedAction: 'OVERFLOW_QUEUE',
      closedQueueId: night.id,
    };
    const patch = (body: object, revision = 1, token = 'admin') =>
      request(`/queues/${own.id}`, 'PATCH', { ...envelope(revision), hours: body }, token);
    const codeOf = async (response: TestResponse) => (await response.json()).code;
    for (const wrong of [
      { businessHoursId: 'office' },
      { businessHoursId: randomUUID() },
      { businessHoursId: draft.id },
      { businessHoursId: null },
      { closedAction: 'VOICEMAIL' },
      { closedAction: 'HANGUP' },
      { closedQueueId: null },
      { closedQueueId: own.id },
      { extra: 1 },
    ])
      assert.equal(
        await codeOf(await patch({ ...hours, ...wrong })),
        'VALIDATION_FAILED',
        JSON.stringify(wrong),
      );
    assert.equal((await patch(hours, 1, 'supervisor')).status, 403);
    const elsewhere = randomUUID();
    await owner.tenant.create({
      data: { id: elsewhere, name: 'Other', slug: elsewhere, sipDomain: `${elsewhere}.test` },
    });
    const foreign = await schedule('ACTIVE', elsewhere);
    assert.equal(
      await codeOf(await patch({ ...hours, businessHoursId: foreign.id })),
      'VALIDATION_FAILED',
    );
    const legacy = await owner.queue.create({
      data: { tenantId, name: randomUUID(), teamId, channels: ['VOICE'] },
    });
    assert.equal(
      await codeOf(await patch({ ...hours, closedQueueId: legacy.id })),
      'VOICE_CONFIG_V1_REQUIRED',
    );
    assert.deepEqual((await read()).hours, always);
    const saved = await patch(hours);
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual((await saved.json()).hours, hours);
    assert.deepEqual((await read()).hours, hours);
    // the rest of the queue is as it was, and saving the rest keeps the hours
    const { distribution } = await read();
    const other = await request(`/queues/${own.id}`, 'PATCH', { ...envelope(2), distribution });
    assert.equal(other.status, 200);
    assert.deepEqual((await read()).hours, hours);
    const settings = new BusinessHoursSettings(db);
    const actor = { tenantId, userId: admin };
    const listed = (await settings.list(actor)).schedules.find((row) => row.id === office.id)!;
    assert.deepEqual(listed.usedBy, [{ id: own.id, name: (await read()).name, kind: 'QUEUE' }]);
    // a Supervisor does not see the queues of another team
    await owner.user.update({ where: { id: supervisor }, data: { teamId: otherTeam } });
    const seen = await settings.list({ tenantId, userId: supervisor });
    assert.deepEqual(seen.schedules.find((row) => row.id === office.id)!.usedBy, []);
    await owner.user.update({ where: { id: supervisor }, data: { teamId } });
    // an Admin who is saving the schedule makes the queue wait or report busy, never a deadlock
    let finished: Promise<{ status: number }> | undefined;
    await owner.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM business_hours WHERE id=${office.id}::uuid FOR NO KEY UPDATE`;
      finished = patch(hours, 3);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR KEY SHARE`;
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    assert.equal((await finished!).status, 409);
    await assert.rejects(settings.remove(actor, office.id, {}), { code: 'IN_USE' });
    await assert.rejects(
      settings.save(actor, office.id, {
        timezone: office.timezone,
        weekly: office.weekly,
        status: 'DRAFT',
      }),
      { code: 'VALIDATION_FAILED' },
    );
    assert.equal((await patch(always, 3)).status, 200);
    await settings.remove(actor, office.id, {});
  });
  await context.test(
    'legacy queued/assigned/active/wrapup and target agent protect replacement',
    async () => {
      const legacy = await owner.queue.create({
        data: { tenantId, name: randomUUID(), teamId: otherTeam, channels: ['VOICE'] },
      });
      for (const state of ['QUEUED', 'ASSIGNED', 'ACTIVE', 'WRAPUP'] as const) {
        const interaction = await owner.interaction.create({
          data: {
            tenantId,
            queueId: legacy.id,
            agentId: agent,
            channel: 'VOICE',
            direction: 'INBOUND',
            state,
          },
        });
        const result = await request(`/people/users/${agent}/skills`, 'PUT', {
          ...envelope(2),
          items: [],
        });
        assert.equal((await result.json()).code, 'CONFIG_BUSY');
        await owner.interaction.update({
          where: { id: interaction.id },
          data: { state: 'COMPLETED' },
        });
      }
      const targeted = await owner.interaction.create({
        data: {
          tenantId,
          queueId: legacy.id,
          channel: 'VOICE',
          direction: 'INBOUND',
          state: 'QUEUED',
          metadata: { targetAgentId: agent },
        },
      });
      const result = await request(`/people/users/${agent}/skills`, 'PUT', {
        ...envelope(2),
        items: [],
      });
      assert.equal((await result.json()).code, 'CONFIG_BUSY');
      await owner.interaction.update({ where: { id: targeted.id }, data: { state: 'COMPLETED' } });
      assert.equal(
        (await (await request(`/people/users/${agent}/skills`)).json()).configRevision,
        2,
      );
    },
  );
  await context.test(
    'A1 User-first and FK reference lock contention returns CONFIG_BUSY promptly',
    async () => {
      const referencedSkill = await create('skills');
      const legacyQueue = await owner.queue.create({
        data: { tenantId, name: randomUUID(), teamId, channels: ['VOICE'] },
      });
      const interaction = await owner.interaction.create({
        data: {
          tenantId,
          queueId: legacyQueue.id,
          agentId: agent,
          channel: 'VOICE',
          direction: 'INBOUND',
          state: 'COMPLETED',
        },
      });
      for (const table of ['users', 'skills']) {
        let release!: () => void;
        let acquired!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const ready = new Promise<void>((resolve) => {
          acquired = resolve;
        });
        const locking = owner.$transaction(
          async (tx) => {
            if (table === 'users')
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:${randomUUID()}`},0))`;
            await tx.$queryRawUnsafe(
              `SELECT id FROM ${table} WHERE id=$1::uuid FOR ${table === 'users' ? 'NO KEY UPDATE' : 'UPDATE'}`,
              table === 'users' ? agent : referencedSkill.id,
            );
            if (table === 'users')
              await tx.$queryRaw`SELECT id FROM interactions WHERE tenant_id=${tenantId}::uuid AND id=${interaction.id}::uuid FOR UPDATE`;
            acquired();
            await gate;
          },
          { timeout: 10000 },
        );
        await ready;
        try {
          const start = Date.now();
          const result = await request(`/queues/${queue.id}/required-skills`, 'PUT', {
            ...envelope(3),
            items: table === 'users' ? [] : [{ skillId: referencedSkill.id, minLevel: 1 }],
          });
          assert.equal((await result.json()).code, 'CONFIG_BUSY');
          assert.ok(Date.now() - start < 3000);
        } finally {
          release();
          await locking;
        }
      }
      assert.equal(
        (await (await request(`/queues/${queue.id}/required-skills`)).json()).configRevision,
        3,
      );
    },
  );
  await context.test(
    'exclusive configuration fence rejects multiread projection without mixed revisions',
    async () => {
      let release!: () => void;
      let acquired!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      const writer = owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:voice-config:${tenantId}`},0))`;
          acquired();
          await gate;
        },
        { timeout: 10000 },
      );
      await ready;
      try {
        for (const path of [
          `/queues/${queue.id}/required-skills`,
          `/people/users/${agent}/skills`,
          `/eligibility?queueId=${queue.id}`,
          '/people/roster',
          '/destinations',
        ]) {
          const result = await request(path);
          assert.equal(result.status, 409);
          assert.equal((await result.json()).code, 'CONFIG_BUSY');
        }
      } finally {
        release();
        await writer;
      }
      assert.equal(
        (await (await request(`/queues/${queue.id}/required-skills`)).json()).configRevision,
        3,
      );
    },
  );
  await context.test(
    'app-role final CONFIG_UPDATE guard rolls back missing revision or success audit',
    async () => {
      for (const bumpRevision of [false, true]) {
        const commandId = randomUUID();
        await assert.rejects(
          withTenantDatabaseTransaction(db, tenantId, async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:voice-command:${tenantId}:${commandId}`},0))`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:voice-config:${tenantId}`},0))`;
            await tx.$executeRaw`INSERT INTO voice_config_commands(tenant_id,command_id,actor_user_id,action,resource_id,payload_digest,expected_revision,command_kind) VALUES(${tenantId}::uuid,${commandId}::uuid,${admin}::uuid,'AGENT_SKILLS_REPLACE',${agent}::uuid,${'c'.repeat(64)},2,'CONFIG_UPDATE')`;
            await tx.$executeRaw`SELECT set_config('app.voice_config_command',${commandId},true)`;
            await tx.$executeRaw`UPDATE agent_skills SET level=4 WHERE tenant_id=${tenantId}::uuid AND user_id=${agent}::uuid AND skill_id=${skill.id}::uuid`;
            if (bumpRevision)
              await tx.$executeRaw`UPDATE users SET config_revision=config_revision+1 WHERE tenant_id=${tenantId}::uuid AND id=${agent}::uuid`;
            await tx.$executeRaw`INSERT INTO voice_config_command_receipts(tenant_id,command_id,result_summary) VALUES(${tenantId}::uuid,${commandId}::uuid,'{}')`;
            await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
          }),
          /VOICE_CONFIG_FINAL_(REVISION|EVIDENCE)_REQUIRED/,
        );
        const after = await owner.user.findUniqueOrThrow({ where: { id: agent } });
        assert.equal(after.configRevision, 2);
        const assignment = await owner.agentSkill.findUniqueOrThrow({
          where: { userId_skillId: { userId: agent, skillId: skill.id } },
        });
        assert.equal(assignment.level, 3);
        const commands = await owner.$queryRaw<
          { count: bigint }[]
        >`SELECT count(*) FROM voice_config_commands WHERE tenant_id=${tenantId}::uuid AND command_id=${commandId}::uuid`;
        assert.equal(Number(commands[0].count), 0);
      }
    },
  );
  await context.test(
    'app-role assignment guard detects legacy metadata targets before commit',
    async () => {
      const legacy = await owner.queue.create({
        data: { tenantId, name: randomUUID(), teamId: otherTeam, channels: ['VOICE'] },
      });
      await owner.queueSkill.create({
        data: { tenantId, queueId: legacy.id, skillId: foreignSkill.id, minLevel: 1 },
      });
      for (const targetKey of ['targetAgentId', 'target_agent_id']) {
        const interaction = await owner.interaction.create({
          data: {
            tenantId,
            queueId: legacy.id,
            channel: 'VOICE',
            direction: 'INBOUND',
            state: 'QUEUED',
            metadata: { [targetKey]: agent },
          },
        });
        const commandId = randomUUID();
        try {
          await assert.rejects(
            withTenantDatabaseTransaction(db, tenantId, async (tx) => {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:voice-config:${tenantId}`},0))`;
              await tx.$executeRaw`INSERT INTO voice_config_commands(tenant_id,command_id,actor_user_id,action,resource_id,payload_digest,expected_revision,command_kind) VALUES(${tenantId}::uuid,${commandId}::uuid,${admin}::uuid,'AGENT_SKILLS_REPLACE',${agent}::uuid,${'d'.repeat(64)},2,'CONFIG_UPDATE')`;
              await tx.$executeRaw`SELECT set_config('app.voice_config_command',${commandId},true)`;
              await tx.$executeRaw`UPDATE agent_skills SET level=4 WHERE tenant_id=${tenantId}::uuid AND user_id=${agent}::uuid AND skill_id=${skill.id}::uuid`;
            }),
            /CONFIG_BUSY/,
          );
        } finally {
          await owner.interaction.update({
            where: { id: interaction.id },
            data: { state: 'ABANDONED' },
          });
        }
        assert.equal(
          (await owner.user.findUniqueOrThrow({ where: { id: agent } })).configRevision,
          2,
        );
        assert.equal(
          (
            await owner.agentSkill.findUniqueOrThrow({
              where: { userId_skillId: { userId: agent, skillId: skill.id } },
            })
          ).level,
          3,
        );
      }
    },
  );
  await context.test(
    'B5 activation requires a live direct runtime, requirements and reserved node',
    async () => {
      const nodeId = `b5-${randomUUID()}`;
      assert.equal((await (await request('/capabilities')).json()).managedRouting.ready, false);
      await owner.$executeRaw`INSERT INTO voice_managed_runtime_readiness(tenant_id,telephony_node_id,version,direct_wired,expires_at) VALUES(${tenantId}::uuid,${nodeId},1,false,clock_timestamp()+interval '1 minute')`;
      assert.equal((await (await request('/capabilities')).json()).managedRouting.ready, false);
      await owner.$executeRaw`UPDATE voice_managed_runtime_readiness SET direct_wired=true,expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=${tenantId}::uuid`;
      assert.equal((await (await request('/capabilities')).json()).managedRouting.ready, false);
      await owner.$executeRaw`UPDATE voice_managed_runtime_readiness SET expires_at=clock_timestamp()+interval '1 minute' WHERE tenant_id=${tenantId}::uuid`;
      assert.equal((await (await request('/capabilities')).json()).managedRouting.ready, true);
      const empty = await create('queues');
      const missing = await request(`/queues/${empty.id}`, 'PATCH', {
        ...envelope(),
        isActive: true,
      });
      assert.equal(missing.status, 400);
      assert.equal((await missing.json()).code, 'VALIDATION_FAILED');
      const activated = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(3),
        isActive: true,
      });
      assert.equal(activated.status, 200, await activated.clone().text());
      assert.equal((await activated.json()).configRevision, 4);
      const runtime = await request(`/queues/${queue.id}/runtime`);
      const projected = await runtime.json();
      assert.equal(projected.ready, true);
      assert.deepEqual(projected.policy, {
        version: 1,
        offerTimeoutSec: 20,
        maxTotalPreanswerSec: 60,
        terminalAction: 'HANGUP',
        skipTimedOutAgent: true,
      });
      // AM2.1: an active queue takes other values too, and they do not stop it from being activated
      const tuned = await create('queues');
      await request(`/queues/${tuned.id}/required-skills`, 'PUT', {
        ...envelope(),
        items: [{ skillId: skill.id, minLevel: 1 }],
      });
      for (const [revision, change] of [
        [2, { isActive: true }],
        [3, { distribution: tunedDistribution }],
        [4, { isActive: false }],
        [5, { isActive: true }],
      ] as const) {
        const changed = await request(`/queues/${tuned.id}`, 'PATCH', {
          ...envelope(revision),
          ...change,
        });
        assert.equal(changed.status, 200, await changed.clone().text());
      }
      assert.deepEqual((await (await request(`/queues/${tuned.id}`)).json()).distribution, {
        ...tunedDistribution,
        skillRelaxAfterSec: 0,
        skillRelaxBy: 1,
      });
      const destinationId = randomUUID();
      await owner.voiceDestination.create({
        data: {
          id: destinationId,
          tenantId,
          destination: '4501',
          queueId: queue.id,
          isActive: false,
          voiceConfigVersion: 1,
        },
      });
      await owner.$executeRaw`UPDATE tenant_voice_provisioning_policies SET destination_pool=${JSON.stringify([{ destinationId, telephonyNodeId: `${nodeId}-other` }])}::jsonb,revision=revision+1 WHERE tenant_id=${tenantId}::uuid`;
      const wrongNode = await request(`/destinations/${destinationId}/binding`, 'PUT', {
        ...envelope(),
        queueId: queue.id,
        isActive: true,
      });
      assert.equal((await wrongNode.json()).code, 'CAPABILITY_NOT_READY');
      await owner.$executeRaw`UPDATE tenant_voice_provisioning_policies SET destination_pool=${JSON.stringify([{ destinationId, telephonyNodeId: nodeId }])}::jsonb,revision=revision+1 WHERE tenant_id=${tenantId}::uuid`;
      const bound = await request(`/destinations/${destinationId}/binding`, 'PUT', {
        ...envelope(),
        queueId: queue.id,
        isActive: true,
      });
      assert.equal(bound.status, 200, await bound.clone().text());
      const clearing = await request(`/queues/${queue.id}/required-skills`, 'PUT', {
        ...envelope(4),
        items: [],
      });
      assert.equal(clearing.status, 400);
      const foreignQueue = await create('queues', otherTeam);
      assert.equal(
        (await request(`/queues/${foreignQueue.id}/runtime`, 'GET', undefined, 'supervisor'))
          .status,
        404,
      );
      await owner.$executeRaw`UPDATE voice_managed_runtime_readiness SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=${tenantId}::uuid`;
      const disabled = await request(`/destinations/${destinationId}/binding`, 'PUT', {
        ...envelope(2),
        queueId: queue.id,
        isActive: false,
      });
      assert.equal(disabled.status, 200, await disabled.clone().text());
      const stopped = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(4),
        isActive: false,
      });
      assert.equal(stopped.status, 200, await stopped.clone().text());
    },
  );
  await context.test(
    'B5 pending teardown remains busy and exposes authoritative reconciliation state',
    async () => {
      const interaction = await owner.interaction.create({
        data: {
          tenantId,
          queueId: queue.id,
          channel: 'VOICE',
          direction: 'INBOUND',
          state: 'ABANDONED',
          externalId: randomUUID(),
        },
      });
      await owner.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,telephony_node_id,call_uuid,first_queue_entered_at,preanswer_deadline,terminal_reason) SELECT ${tenantId}::uuid,${interaction.id}::uuid,'b5-projection',${interaction.externalId!},stamp,stamp+interval '60 seconds','PREANSWER_DEADLINE_EXCEEDED' FROM (SELECT clock_timestamp() AS stamp) entered`;
      const teardownId = randomUUID();
      await owner.$executeRaw`INSERT INTO voice_managed_commands(tenant_id,id,interaction_id,telephony_node_id,call_uuid,command_type,payload) VALUES(${tenantId}::uuid,${teardownId}::uuid,${interaction.id}::uuid,'b5-projection',${interaction.externalId!},'call.hangup','{}')`;
      await owner.interactionEvent.create({
        data: {
          tenantId,
          interactionId: interaction.id,
          type: 'interaction.managed_terminal',
          payload: { reason: 'PREANSWER_DEADLINE_EXCEEDED' },
        },
      });
      assert.equal(
        (await (await request(`/queues/${queue.id}/runtime`)).json()).terminal?.teardownState,
        'PENDING',
      );
      const revision = (await (await request(`/queues/${queue.id}`)).json()).configRevision;
      const busy = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(revision),
        name: 'Cannot edit before teardown',
      });
      assert.equal((await busy.json()).code, 'CONFIG_BUSY');
      await owner.$executeRaw`UPDATE voice_managed_commands SET last_error='MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN' WHERE tenant_id=${tenantId}::uuid AND id=${teardownId}::uuid`;
      assert.equal(
        (await (await request(`/queues/${queue.id}/runtime`)).json()).terminal?.teardownState,
        'ACTION_REQUIRED',
      );
      await owner.$executeRaw`UPDATE voice_managed_commands SET status='CONFIRMED',last_error=NULL,confirmed_at=clock_timestamp() WHERE tenant_id=${tenantId}::uuid AND id=${teardownId}::uuid`;
      assert.equal(
        (await (await request(`/queues/${queue.id}/runtime`)).json()).terminal?.teardownState,
        'CONFIRMED',
      );
      const saved = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(revision),
        name: 'Readback after teardown',
      });
      assert.equal(saved.status, 200, await saved.clone().text());
    },
  );
  await context.test('#977 replacing v1 skills keeps the agent legacy skill', async () => {
    const legacySkill = await owner.skill.create({
      data: { tenantId, name: `legacy-${randomUUID()}` },
    });
    await owner.agentSkill.create({
      data: { tenantId, userId: agent, skillId: legacySkill.id, level: 2 },
    });
    const current = await (await request(`/people/users/${agent}/skills`)).json();
    const result = await request(`/people/users/${agent}/skills`, 'PUT', {
      ...envelope(current.configRevision),
      items: [{ skillId: skill.id, level: 4 }],
    });
    assert.equal(result.status, 200, await result.clone().text());
    const rows = await owner.agentSkill.findMany({
      where: { tenantId, userId: agent },
      select: { skillId: true, level: true },
    });
    assert.deepEqual(
      rows.map((row) => `${row.skillId}:${row.level}`).sort(),
      [`${legacySkill.id}:2`, `${skill.id}:4`].sort(),
    );
    const withLegacy = await request(`/people/users/${agent}/skills`, 'PUT', {
      ...envelope(current.configRevision + 1),
      items: [
        { skillId: skill.id, level: 4 },
        { skillId: legacySkill.id, level: 2 },
      ],
    });
    assert.equal(withLegacy.status, 409, 'legacy skill is still not writable through v1');
    assert.equal((await withLegacy.json()).code, 'REFERENCE_SCOPE_MISMATCH');
    await owner.agentSkill.delete({
      where: { userId_skillId: { userId: agent, skillId: legacySkill.id } },
    });
  });
  await context.test(
    '#991 a managed queue can enable recording and be enabled; auto QM and manual transcription are still blocked',
    async () => {
      await owner.$executeRaw`UPDATE voice_managed_runtime_readiness SET expires_at=clock_timestamp()+interval '1 minute' WHERE tenant_id=${tenantId}::uuid`;
      const revisionOf = async () =>
        (await (await request(`/queues/${queue.id}`)).json()).configRevision;
      assert.equal((await (await request(`/queues/${queue.id}`)).json()).recordingEnabled, false);
      const invalid = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(await revisionOf()),
        recordingEnabled: 'yes',
      });
      assert.equal(invalid.status, 400);
      const enabled = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(await revisionOf()),
        recordingEnabled: true,
      });
      assert.equal(enabled.status, 200, await enabled.clone().text());
      assert.equal((await enabled.json()).recordingEnabled, true);
      const audit = await owner.$queryRaw<
        { keys: string[] }[]
      >`SELECT changed_keys AS keys FROM voice_config_audit WHERE tenant_id=${tenantId}::uuid AND resource_id=${queue.id}::uuid AND outcome='SUCCEEDED' ORDER BY created_at DESC LIMIT 1`;
      assert.deepEqual(audit[0]?.keys, ['recordingEnabled']);
      const activated = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(await revisionOf()),
        isActive: true,
      });
      assert.equal(activated.status, 200, await activated.clone().text());
      const body = await activated.json();
      assert.equal(body.isActive, true);
      assert.equal(body.recordingEnabled, true);
      // the queue is open but the runtime has expired: a trigger RAISE through UnknownRequestError must get 503, not 500
      await owner.$executeRaw`UPDATE voice_managed_runtime_readiness SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=${tenantId}::uuid`;
      const notReady = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(await revisionOf()),
        recordingEnabled: false,
      });
      assert.equal(notReady.status, 503, await notReady.clone().text());
      assert.equal((await notReady.json()).code, 'CAPABILITY_NOT_READY');
      await owner.$executeRaw`UPDATE voice_managed_runtime_readiness SET expires_at=clock_timestamp()+interval '1 minute' WHERE tenant_id=${tenantId}::uuid`;
      const stopped = await request(`/queues/${queue.id}`, 'PATCH', {
        ...envelope(await revisionOf()),
        isActive: false,
        recordingEnabled: false,
      });
      assert.equal(stopped.status, 200, await stopped.clone().text());
      assert.equal((await stopped.json()).recordingEnabled, false);
      for (const column of ['auto_qm_enabled=true', "transcription_mode='MANUAL'"]) {
        await owner.$executeRawUnsafe(
          `UPDATE queues SET recording_enabled=true,${column} WHERE tenant_id='${tenantId}'::uuid AND id='${queue.id}'::uuid`,
        );
        const blocked = await request(`/queues/${queue.id}`, 'PATCH', {
          ...envelope(await revisionOf()),
          isActive: true,
        });
        assert.equal(blocked.status, 503, await blocked.clone().text());
        assert.equal((await blocked.json()).code, 'RESOURCE_POLICY_NOT_READY');
        await owner.$executeRawUnsafe(
          `UPDATE queues SET recording_enabled=false,auto_qm_enabled=false,transcription_mode='OFF' WHERE tenant_id='${tenantId}'::uuid AND id='${queue.id}'::uuid`,
        );
      }
    },
  );
  await context.test('AM2.4 an Admin turns transcription on and off', async () => {
    const own = await create('queues');
    const read = async () => await (await request(`/queues/${own.id}`)).json();
    const change = async (body: Record<string, unknown>, token = 'admin') =>
      request(
        `/queues/${own.id}`,
        'PATCH',
        { ...envelope((await read()).configRevision), ...body },
        token,
      );
    assert.equal((await change({ recordingPauseEnabled: 'yes' })).status, 400);
    assert.equal((await change({ recordingPauseEnabled: true })).status, 200);
    assert.equal((await read()).recordingPauseEnabled, true);
    const automatic = { mode: 'AUTOMATIC', language: 'en-US' };
    const off = { mode: 'OFF', language: 'th-TH' };
    const ready = async () =>
      (await (await request('/capabilities')).json()).transcription.ready as boolean;
    assert.deepEqual((await read()).transcription, off);
    for (const transcription of [
      { mode: 'MANUAL', language: 'th-TH' },
      { mode: 'AUTOMATIC', language: 'xx' },
      { mode: 'OFF' },
      { ...off, extra: 1 },
      'AUTOMATIC',
    ])
      assert.equal((await change({ recordingEnabled: true, transcription })).status, 400);
    // a deployment without the QM worker
    delete process.env.QM_TRANSCRIPTION;
    assert.equal(await ready(), false);
    const refused = await change({ recordingEnabled: true, transcription: automatic });
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).code, 'CAPABILITY_NOT_READY');
    process.env.QM_TRANSCRIPTION = 'on';
    try {
      assert.equal(await ready(), true);
      assert.equal((await change({ transcription: automatic })).status, 400, 'nothing is recorded');
      assert.equal(
        (await change({ recordingEnabled: true, transcription: automatic }, 'supervisor')).status,
        403,
      );
      const saved = await change({ recordingEnabled: true, transcription: automatic });
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.deepEqual((await read()).transcription, automatic);
      const listed = (await (await request('/queues?limit=100')).json()).items.find(
        (item: { id: string }) => item.id === own.id,
      );
      assert.deepEqual(listed, await read());
      const stopRecording = await change({ recordingEnabled: false });
      assert.equal(stopRecording.status, 400, 'the transcript needs the recording');
      assert.equal((await stopRecording.json()).field, 'transcription');
    } finally {
      delete process.env.QM_TRANSCRIPTION;
    }
    // the worker is gone: the language may change and it may be turned off
    assert.equal(
      (await change({ transcription: { mode: 'AUTOMATIC', language: 'th-TH' } })).status,
      200,
    );
    assert.equal((await change({ recordingEnabled: false, transcription: off })).status, 200);
    const [audit] = await owner.$queryRaw<
      { keys: string[] }[]
    >`SELECT changed_keys AS keys FROM voice_config_audit WHERE tenant_id=${tenantId}::uuid
      AND resource_id=${own.id}::uuid AND outcome='SUCCEEDED' ORDER BY created_at DESC LIMIT 1`;
    assert.deepEqual(audit!.keys, ['recordingEnabled', 'transcription']);
  });
});
