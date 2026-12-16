import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ServerResponse } from 'node:http';
import { tap } from 'rxjs';
import test from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { Prisma, PrismaClient } from '@d-contact/db';
import type { VerifiedOidcClaims } from '@d-contact/workspace-session';
import {
  AgentWorkspaceController,
  AGENT_WORKSPACE_CUSTOMER_ACCESS,
  AGENT_WORKSPACE_DATABASE,
} from './agent-workspace-api.js';
import { AGENT_SIP_CREDENTIALS, type AgentSipCredentialService } from './agent-sip-credentials.js';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';

const owner = new PrismaClient();
type HistoryPage = {
  items: {
    interactionId: string;
    startedAt: string;
    recordedAt: string;
    recordedAtSource: string;
    legacy: boolean;
  }[];
  nextCursor: string | null;
};
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});

function claims(tenantId: string, userId: string): VerifiedOidcClaims {
  const tenantSlug = `tenant-${tenantId}`;
  return {
    tenant_id: tenantId,
    tenant_slug: tenantSlug,
    organization: { [tenantSlug]: { tenant_id: [tenantId] } },
    dc_user_id: userId,
    sid: `session-${userId}`,
    exp: 2_000_000_000,
    realm_access: { roles: ['agent'] },
  };
}

test('the Agent snapshot uses the tenant/user from the token and returns the authoritative Interaction version', async (t) => {
  const applicationRole = await application.$queryRaw<
    { rolname: string; rolsuper: boolean; rolbypassrls: boolean }[]
  >`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
  assert.deepEqual(applicationRole, [
    { rolname: 'dcontact_app', rolsuper: false, rolbypassrls: false },
  ]);
  const tenantAId = randomUUID();
  const tenantBId = randomUUID();
  const agentAId = randomUUID();
  const otherAgentAId = randomUUID();
  const agentBId = randomUUID();
  const queueAId = randomUUID();
  const queueBId = randomUUID();
  const interactionAId = randomUUID();
  const interactionBId = randomUUID();

  await owner.tenant.createMany({
    data: [
      {
        id: tenantAId,
        name: `Agent tenant A ${tenantAId}`,
        slug: `agent-a-${tenantAId}`,
        sipDomain: `${tenantAId}.agent.test`,
      },
      {
        id: tenantBId,
        name: `Agent tenant B ${tenantBId}`,
        slug: `agent-b-${tenantBId}`,
        sipDomain: `${tenantBId}.agent.test`,
      },
    ],
  });
  await owner.user.createMany({
    data: [
      {
        id: agentAId,
        tenantId: tenantAId,
        email: `agent-a-${tenantAId}@test.local`,
        passwordHash: 'test',
        displayName: 'Agent A',
        role: 'AGENT',
        extension: '5200',
      },
      {
        id: agentBId,
        tenantId: tenantBId,
        email: `agent-b-${tenantBId}@test.local`,
        passwordHash: 'test',
        displayName: 'Agent B',
        role: 'AGENT',
        extension: '6200',
      },
    ],
  });
  await owner.queue.createMany({
    data: [
      { id: queueAId, tenantId: tenantAId, name: 'Customer service A', channels: ['VOICE'] },
      { id: queueBId, tenantId: tenantBId, name: 'Customer service B', channels: ['VOICE'] },
    ],
  });
  await owner.user.create({
    data: {
      id: otherAgentAId,
      tenantId: tenantAId,
      email: `other-${otherAgentAId}@test.local`,
      passwordHash: 'test',
      displayName: 'Other Agent',
      role: 'AGENT',
    },
  });
  await owner.agentStateLog.createMany({
    data: [
      { tenantId: tenantAId, userId: agentAId, state: 'RESERVED' },
      { tenantId: tenantBId, userId: agentBId, state: 'BUSY' },
    ],
  });
  await owner.$executeRaw(
    Prisma.sql`INSERT INTO interactions
      (id, tenant_id, channel, direction, state, queue_id, agent_id, external_id, metadata, offer_expires_at)
      VALUES
      (
        ${interactionAId}::uuid,
        ${tenantAId}::uuid,
        'VOICE',
        'INBOUND',
        'ASSIGNED',
        ${queueAId}::uuid,
        ${agentAId}::uuid,
        ${`agent-a-${interactionAId}`},
        ${JSON.stringify({ caller: '0812345678', telephonyNodeId: 'fs-a' })}::jsonb,
        ${new Date('2026-09-06T10:00:20.000Z')}
      ),
      (
        ${interactionBId}::uuid,
        ${tenantBId}::uuid,
        'VOICE',
        'INBOUND',
        'ACTIVE',
        ${queueBId}::uuid,
        ${agentBId}::uuid,
        ${`agent-b-${interactionBId}`},
        ${JSON.stringify({ caller: '0899999999', telephonyNodeId: 'fs-b' })}::jsonb,
        NULL
      )`,
  );
  const interactionVersion = await owner.interactionEvent.create({
    data: {
      tenantId: tenantAId,
      interactionId: interactionAId,
      type: 'interaction.assigned',
      payload: { agentId: agentAId },
    },
  });

  const verifier = {
    verifyAccessToken: async (token: string) => {
      if (token === 'agent-a-token') return claims(tenantAId, agentAId);
      if (token === 'agent-b-token') return claims(tenantBId, agentBId);
      if (token === 'other-agent-a-token') return claims(tenantAId, otherAgentAId);
      throw new Error('invalid token');
    },
  };
  const leaseRequests: Parameters<AgentSipCredentialService['issue']>[0][] = [];
  const sipLeaseId = randomUUID();
  const leaseProvider: AgentSipCredentialService = {
    issue: async (input) => {
      leaseRequests.push(input);
      return {
        leaseId: input.workSessionLeaseId,
        extension: '5200',
        authorizationUsername: '5200',
        authorizationPassword: 'one-time-sip-secret',
        sipDomain: `${tenantAId}.agent.test`,
        wssUrl: 'wss://fs-b.voice.test:7443',
        telephonyNodeId: 'fs-b',
        iceServers: [{ urls: ['turn:turn.voice.test:3478'] }],
        expiresAt: '2026-09-06T10:15:00.000Z',
      };
    },
    authenticateDirectoryRequest: () => 'fs-b',
    directory: async () => null,
  };

  /** the one customer the team may see */
  let customerAccess: string | undefined;
  @Module({
    controllers: [AgentWorkspaceController],
    providers: [
      { provide: AGENT_WORKSPACE_DATABASE, useValue: application },
      { provide: AGENT_SIP_CREDENTIALS, useValue: leaseProvider },
      {
        provide: AGENT_WORKSPACE_CUSTOMER_ACCESS,
        useValue: async (_transaction: unknown, _actor: unknown, contactId: string) => {
          if (customerAccess === 'error') throw new Error('scope unavailable');
          return contactId === customerAccess;
        },
      },
      { provide: OIDC_ACCESS_TOKEN_VERIFIER, useValue: verifier },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
      { provide: APP_GUARD, useClass: OidcGlobalGuard },
    ],
  })
  class TestModule {}

  let loseNextWrapupResponse = false;
  const app = await NestFactory.create(TestModule, { logger: ['error'] });
  app.useGlobalInterceptors({
    intercept(context, next) {
      return next.handle().pipe(
        tap(() => {
          if (
            loseNextWrapupResponse &&
            context.switchToHttp().getRequest<{ url: string }>().url.endsWith('/wrapup-v1')
          ) {
            loseNextWrapupResponse = false;
            context.switchToHttp().getResponse<ServerResponse>().destroy();
          }
        }),
      );
    },
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    for (const tenantId of [tenantAId, tenantBId]) {
      await owner.commandReceipt.deleteMany({ where: { tenantId } });
      await owner.$executeRaw`DELETE FROM interaction_wrapup_results WHERE tenant_id = ${tenantId}::uuid`;
      await owner.interactionEvent.deleteMany({ where: { tenantId } });
      await owner.interaction.deleteMany({ where: { tenantId } });
      await owner.agentStateLog.deleteMany({ where: { tenantId } });
      await owner.queue.deleteMany({ where: { tenantId } });
      await owner.user.deleteMany({ where: { tenantId } });
      // clear only the test fixtures with the owner in the sandbox; the runtime still keeps immutable provenance
      await owner.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL session_replication_role = 'replica'");
        await tx.tenantSettings.deleteMany({ where: { tenantId } });
      });
      await owner.tenant.delete({ where: { id: tenantId } });
    }
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });

  const address = app.getHttpServer().address() as AddressInfo;
  const response = await fetch(
    `http://127.0.0.1:${address.port}/api/v1/workspace/agent/snapshot?tenantId=${tenantBId}&userId=${agentBId}`,
    { headers: { authorization: 'Bearer agent-a-token' } },
  );

  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { agent: { stateSince: string | null } };
  // #937 the start time of a state comes from the latest log — check the format separately, then compare the whole remainder
  assert.match(body.agent.stateSince ?? '', /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(body, {
    capabilities: { voiceWrapupV1: 1, agentStatusV1: 1 },
    agent: {
      id: agentAId,
      displayName: 'Agent A',
      extension: '5200',
      state: 'RESERVED',
      stateSince: body.agent.stateSince,
      reasonCode: null,
      changedBy: 'SYSTEM',
      afterWork: { state: 'AVAILABLE' },
    },
    interaction: {
      id: interactionAId,
      state: 'ASSIGNED',
      direction: 'INBOUND',
      voiceWrapupPolicy: 'LEGACY',
      version: interactionVersion.id.toString(),
      caller: '0812345678',
      callback: false,
      queue: { id: queueAId, name: 'Customer service A' },
      offerExpiresAt: '2026-09-06T10:00:20.000Z',
      answeredAt: null,
      endedAt: null,
    },
  });

  // a call the system made shows the customer's number only while the team may see that customer
  const teamId = randomUUID();
  const dialedContactId = randomUUID();
  await owner.team.create({ data: { id: teamId, tenantId: tenantAId, name: 'Outbound team' } });
  await owner.user.update({ where: { id: agentAId }, data: { teamId } });
  const { metadata: inboundMetadata } = await owner.interaction.findUniqueOrThrow({
    where: { id: interactionAId },
    select: { metadata: true },
  });
  const callerNow = async () => {
    const reply = await fetch(`http://127.0.0.1:${address.port}/api/v1/workspace/agent/snapshot`, {
      headers: { authorization: 'Bearer agent-a-token' },
    });
    assert.equal(reply.status, 200);
    return ((await reply.json()) as { interaction: { caller: string | null } }).interaction.caller;
  };
  // an incoming call shows its caller, whatever the team may see
  assert.equal(await callerNow(), '0812345678');
  // a caller who withheld the number has none to show
  await owner.interaction.update({
    where: { id: interactionAId },
    data: { metadata: { caller: 'anonymous', telephonyNodeId: 'fs-a' } },
  });
  assert.equal(await callerNow(), null);
  // #1248 what the voice flow gathered comes with the call; entries the API cannot show are left out
  await owner.interaction.update({
    where: { id: interactionAId },
    data: {
      metadata: {
        caller: '0812345678',
        flow: {
          attached: {
            variables: [{ key: 'memberNo', label: 'Member number', value: '5678' }, { key: 'bad' }],
          },
        },
      },
    },
  });
  const withFlow = await fetch(`http://127.0.0.1:${address.port}/api/v1/workspace/agent/snapshot`, {
    headers: { authorization: 'Bearer agent-a-token' },
  });
  assert.deepEqual(
    ((await withFlow.json()) as { interaction: { flowData?: unknown } }).interaction.flowData,
    [{ key: 'memberNo', label: 'Member number', value: '5678' }],
  );
  // AM2.4 the Agent may pause the recording only where the queue says so
  const recordingNow = async () => {
    const reply = await fetch(`http://127.0.0.1:${address.port}/api/v1/workspace/agent/snapshot`, {
      headers: { authorization: 'Bearer agent-a-token' },
    });
    return ((await reply.json()) as { interaction: { recording?: unknown } }).interaction.recording;
  };
  const before = await owner.interaction.findUniqueOrThrow({
    where: { id: interactionAId },
    select: { state: true, queueId: true },
  });
  await owner.interaction.update({ where: { id: interactionAId }, data: { state: 'ACTIVE' } });
  assert.equal(await recordingNow(), undefined);
  await owner.queue.update({
    where: { id: before.queueId! },
    data: { recordingEnabled: true, recordingPauseResumeEnabled: true },
  });
  assert.deepEqual(await recordingNow(), { paused: false, started: false, confirmed: false });
  const recording = await owner.recording.create({
    data: {
      tenantId: tenantAId,
      interactionId: interactionAId,
      storageKey: 'snapshot.wav',
      telephonyPath: '/snapshot.wav',
      startedAt: new Date(),
    },
  });
  assert.deepEqual(await recordingNow(), { paused: false, request: 0, confirmed: true });
  await owner.recording.update({
    where: { id: recording.id },
    data: { pauseIntervals: [{ startedAt: 'a' }], captureState: 'PENDING' },
  });
  assert.deepEqual(await recordingNow(), { paused: true, request: 0, confirmed: false });
  await owner.recording.update({ where: { id: recording.id }, data: { captureState: 'PAUSED' } });
  assert.deepEqual(await recordingNow(), { paused: true, request: 0, confirmed: true });
  await owner.recording.delete({ where: { id: recording.id } });
  await owner.interaction.update({ where: { id: interactionAId }, data: { state: before.state } });
  for (const source of ['AGENT_CALLBACK', 'OUTBOUND_PREVIEW']) {
    await owner.interaction.update({
      where: { id: interactionAId },
      data: {
        metadata: { source, destination: '0899990000', destinationContactId: dialedContactId },
      },
    });
    customerAccess = undefined;
    assert.equal(await callerNow(), null);
    customerAccess = 'error';
    assert.equal(await callerNow(), null);
    customerAccess = dialedContactId;
    assert.equal(await callerNow(), '0899990000');
  }
  // an old call without the recorded customer and without a linked one
  await owner.interaction.update({
    where: { id: interactionAId },
    data: { metadata: { source: 'AGENT_CALLBACK', destination: '0899990000' } },
  });
  assert.equal(await callerNow(), null);
  await owner.interaction.update({
    where: { id: interactionAId },
    data: { metadata: inboundMetadata as Prisma.InputJsonValue },
  });
  await owner.user.update({ where: { id: agentAId }, data: { teamId: null } });
  await owner.team.delete({ where: { id: teamId } });

  await owner.$executeRaw(
    Prisma.sql`UPDATE interactions SET state = 'WRAPUP', ended_at = ${new Date('2026-09-06T10:01:00.000Z')} WHERE id = ${interactionAId}::uuid`,
  );
  const unsupportedNote = await fetch(
    `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${interactionAId}/wrapup`,
    {
      method: 'POST',
      headers: { authorization: 'Bearer agent-a-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        disposition: 'CUSTOMER_ASSISTED',
        commandId: randomUUID(),
        note: 'must not be silently discarded',
      }),
    },
  );
  assert.equal(unsupportedNote.status, 400);
  assert.equal(((await unsupportedNote.json()) as { code: string }).code, 'VALIDATION_FAILED');

  const wrapup = await fetch(
    `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${interactionAId}/wrapup`,
    {
      method: 'POST',
      headers: { authorization: 'Bearer agent-a-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        disposition: 'CUSTOMER_ASSISTED',
        commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
      }),
    },
  );
  assert.equal(wrapup.status, 201);
  assert.deepEqual(await wrapup.json(), {
    interactionId: interactionAId,
    state: 'COMPLETED',
    disposition: 'CUSTOMER_ASSISTED',
  });
  const repeatedWrapup = await fetch(
    `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${interactionAId}/wrapup`,
    {
      method: 'POST',
      headers: { authorization: 'Bearer agent-a-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        disposition: 'CUSTOMER_ASSISTED',
        commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
      }),
    },
  );
  assert.equal(repeatedWrapup.status, 201);
  assert.deepEqual(await repeatedWrapup.json(), {
    interactionId: interactionAId,
    state: 'COMPLETED',
    disposition: 'CUSTOMER_ASSISTED',
  });

  await owner.$executeRaw`UPDATE queues SET voice_wrapup_policy = 'VOICE_NOTE_V1' WHERE id = ${queueAId}::uuid`;
  const noteInteractionId = randomUUID();
  await owner.interaction.create({
    data: {
      id: noteInteractionId,
      tenantId: tenantAId,
      agentId: agentAId,
      queueId: queueAId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'WRAPUP',
    },
  });
  const noteCommandId = randomUUID();
  const noteUrl = `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${noteInteractionId}`;
  const noteHeaders = { authorization: 'Bearer agent-a-token', 'content-type': 'application/json' };
  const noteInput = {
    commandId: noteCommandId,
    disposition: 'CUSTOMER_ASSISTED',
    note: '  Summary 😀\r\nSecond line  ',
  };
  const submitNote = (input = noteInput) =>
    fetch(`${noteUrl}/wrapup-v1`, {
      method: 'POST',
      headers: noteHeaders,
      body: JSON.stringify(input),
    });
  for (const note of ['', '  \r\n ', 'x'.repeat(2001), '\u0000', '\ud800']) {
    const invalidNote = await submitNote({ ...noteInput, note });
    assert.equal(invalidNote.status, 400);
    assert.equal(invalidNote.headers.get('cache-control'), 'no-store');
    const invalidBody = (await invalidNote.json()) as { field: string; correlationId: string };
    assert.equal(invalidBody.field, 'note');
    assert.equal(invalidBody.correlationId, invalidNote.headers.get('x-correlation-id'));
  }
  const legacyBypass = await fetch(`${noteUrl}/wrapup`, {
    method: 'POST',
    headers: noteHeaders,
    body: JSON.stringify({ commandId: randomUUID(), disposition: 'CUSTOMER_ASSISTED' }),
  });
  assert.equal(legacyBypass.status, 409);
  assert.equal(((await legacyBypass.json()) as { code: string }).code, 'WRAPUP_V1_REQUIRED');
  await assert.rejects(
    owner.interaction.update({
      where: { id: noteInteractionId },
      data: { state: 'COMPLETED', wrapUpCode: 'CUSTOMER_ASSISTED' },
    }),
    /WRAPUP_V1_REQUIRED/,
  );
  await application
    .$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT set_config('app.tenant_id', ${tenantAId}, true)`;
      const affected =
        await transaction.$executeRaw`UPDATE interactions SET state = 'COMPLETED', wrap_up_code = 'CUSTOMER_ASSISTED' WHERE id = ${noteInteractionId}::uuid`;
      assert.equal(affected, 1);
      assert.equal(
        (await transaction.interaction.findUniqueOrThrow({ where: { id: noteInteractionId } }))
          .voiceWrapupPolicy,
        'VOICE_NOTE_V1',
      );
    })
    .catch((error: unknown) => assert.match(String(error), /WRAPUP_V1_REQUIRED/));
  assert.equal(
    (await owner.interaction.findUniqueOrThrow({ where: { id: noteInteractionId } })).state,
    'WRAPUP',
  );
  assert.equal(
    await owner.interactionWrapupResult.count({ where: { interactionId: noteInteractionId } }),
    0,
  );
  await assert.rejects(
    owner.interaction.update({
      where: { id: noteInteractionId },
      data: { voiceWrapupPolicy: 'LEGACY' },
    }),
    /WRAPUP_POLICY_IMMUTABLE/,
  );
  const [savedNote, initialReplay] = await Promise.all([submitNote(), submitNote()]);
  assert.equal(savedNote.status, 200, await savedNote.clone().text());
  assert.equal(savedNote.headers.get('cache-control'), 'no-store');
  const savedResult = (await savedNote.json()) as { recordedAt: string };
  assert.deepEqual(savedResult, {
    interactionId: noteInteractionId,
    policyVersion: 1,
    state: 'COMPLETED',
    disposition: 'CUSTOMER_ASSISTED',
    // #AM3: a tenant whose dispositions were never seeded records the legacy body without one
    dispositionId: null,
    dispositionCode: null,
    dispositionName: null,
    note: 'Summary 😀\nSecond line',
    recordedAt: savedResult.recordedAt,
    recordedAtSource: 'SERVER_COMMIT',
    legacy: false,
  });
  assert.ok(Number.isFinite(Date.parse(savedResult.recordedAt)));
  assert.equal(initialReplay.status, 200);
  assert.deepEqual(await initialReplay.json(), savedResult);
  const replayNote = await submitNote();
  assert.equal(replayNote.status, 200);
  assert.deepEqual(await replayNote.json(), savedResult);
  const concurrentReplays = await Promise.all([submitNote(), submitNote(), submitNote()]);
  for (const response of concurrentReplays) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), savedResult);
  }
  const changedNote = await submitNote({ ...noteInput, note: 'different intent' });
  assert.equal(changedNote.status, 409);
  assert.equal(((await changedNote.json()) as { code: string }).code, 'COMMAND_PAYLOAD_MISMATCH');
  const readNote = await fetch(`${noteUrl}/wrapup-result`, { headers: noteHeaders });
  assert.equal(readNote.status, 200);
  assert.deepEqual(await readNote.json(), savedResult);
  const commandStatus = await fetch(`${noteUrl}/wrapup-commands/${noteCommandId}`, {
    headers: noteHeaders,
  });
  assert.equal(commandStatus.status, 200);
  const statusResult = (await commandStatus.json()) as { status: string };
  assert.equal(statusResult.status, 'COMMITTED');
  assert.equal(JSON.stringify(statusResult).includes('Summary'), false);
  const otherTenantRead = await fetch(`${noteUrl}/wrapup-result`, {
    headers: { authorization: 'Bearer agent-b-token' },
  });
  assert.equal(otherTenantRead.status, 404);
  const otherOwnerRead = await fetch(`${noteUrl}/wrapup-result`, {
    headers: { authorization: 'Bearer other-agent-a-token' },
  });
  assert.equal(otherOwnerRead.status, 404);
  const otherOwnerCommand = await fetch(`${noteUrl}/wrapup-commands/${noteCommandId}`, {
    headers: { authorization: 'Bearer other-agent-a-token' },
  });
  assert.equal(otherOwnerCommand.status, 404);
  const legacyDetail = await fetch(
    `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${interactionAId}/wrapup-result`,
    { headers: noteHeaders },
  );
  assert.equal(legacyDetail.status, 200);
  const legacyResult = (await legacyDetail.json()) as {
    note: unknown;
    legacy: boolean;
    recordedAtSource: string;
  };
  assert.equal(legacyResult.note, null);
  assert.equal(legacyResult.legacy, true);
  assert.equal(legacyResult.recordedAtSource, 'LEGACY_EVENT');
  assert.equal(
    await owner.interactionEvent.count({
      where: { interactionId: noteInteractionId, type: 'interaction.wrapup_completed' },
    }),
    1,
  );
  for (const role of ['SUPERVISOR', 'ADMIN'] as const) {
    await owner.user.update({ where: { id: agentAId }, data: { role } });
    assert.equal((await fetch(`${noteUrl}/wrapup-result`, { headers: noteHeaders })).status, 403);
  }
  await owner.user.update({ where: { id: agentAId }, data: { role: 'AGENT' } });
  await owner.user.update({ where: { id: agentAId }, data: { isActive: false } });
  assert.equal((await fetch(`${noteUrl}/wrapup-result`, { headers: noteHeaders })).status, 403);
  await owner.user.update({ where: { id: agentAId }, data: { isActive: true } });
  const receiptWithoutNote = await owner.commandReceipt.findFirstOrThrow({
    where: { commandId: noteCommandId },
  });
  assert.equal(JSON.stringify(receiptWithoutNote.result).includes('Summary'), false);
  assert.ok(receiptWithoutNote.payloadDigest);
  await assert.rejects(
    application.$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT set_config('app.tenant_id', ${tenantAId}, true)`;
      await transaction.interaction.update({
        where: { id: noteInteractionId },
        data: { wrapUpCode: 'FOLLOW_UP_REQUIRED' },
      });
      await transaction.$executeRaw`SET CONSTRAINTS interactions_wrapup_result_guard IMMEDIATE`;
    }),
    /WRAPUP_RESULT_MISMATCH/,
  );
  assert.equal(
    (await owner.interaction.findUniqueOrThrow({ where: { id: noteInteractionId } })).wrapUpCode,
    'CUSTOMER_ASSISTED',
  );
  const resultWithoutTenant = await application.interactionWrapupResult.findMany();
  assert.equal(resultWithoutTenant.length, 0);
  await assert.rejects(
    application.$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT set_config('app.tenant_id', ${tenantAId}, true)`;
      await transaction.$executeRaw`UPDATE interaction_wrapup_results SET note = 'overwrite' WHERE interaction_id = ${noteInteractionId}::uuid`;
    }),
    /permission denied/,
  );
  await assert.rejects(
    application.$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT set_config('app.tenant_id', ${tenantAId}, true)`;
      await transaction.interactionWrapupResult.delete({
        where: { interactionId: noteInteractionId },
      });
    }),
    /permission denied/,
  );
  const createNoteInteraction = () =>
    owner.interaction.create({
      data: {
        tenantId: tenantAId,
        agentId: agentAId,
        queueId: queueAId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'WRAPUP',
      },
    });
  const responseLossInteraction = await createNoteInteraction();
  const responseLossUrl = `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${responseLossInteraction.id}`;
  const responseLossInput = {
    commandId: randomUUID(),
    disposition: 'FOLLOW_UP_REQUIRED',
    note: 'committed response loss',
  };
  loseNextWrapupResponse = true;
  await assert.rejects(
    fetch(`${responseLossUrl}/wrapup-v1`, {
      method: 'POST',
      headers: noteHeaders,
      body: JSON.stringify(responseLossInput),
    }),
  );
  assert.equal(
    (await owner.interaction.findUniqueOrThrow({ where: { id: responseLossInteraction.id } }))
      .state,
    'COMPLETED',
  );
  const recoveredCommand = await fetch(
    `${responseLossUrl}/wrapup-commands/${responseLossInput.commandId}`,
    { headers: noteHeaders },
  );
  assert.equal(recoveredCommand.status, 200);
  assert.equal(((await recoveredCommand.json()) as { status: string }).status, 'COMMITTED');
  const recoveredDetail = await fetch(`${responseLossUrl}/wrapup-result`, { headers: noteHeaders });
  assert.equal(recoveredDetail.status, 200);
  const recoveredResult = await recoveredDetail.json();
  const responseLossReplay = await fetch(`${responseLossUrl}/wrapup-v1`, {
    method: 'POST',
    headers: noteHeaders,
    body: JSON.stringify(responseLossInput),
  });
  assert.equal(responseLossReplay.status, 200);
  assert.deepEqual(await responseLossReplay.json(), recoveredResult);
  assert.equal(
    await owner.interactionEvent.count({ where: { interactionId: responseLossInteraction.id } }),
    1,
  );
  for (const note of ['😀', '😀'.repeat(2000)]) {
    const boundaryInteraction = await createNoteInteraction();
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${boundaryInteraction.id}/wrapup-v1`,
      {
        method: 'POST',
        headers: noteHeaders,
        body: JSON.stringify({ disposition: 'CUSTOMER_ASSISTED', commandId: randomUUID(), note }),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(((await response.json()) as { note: string }).note, note);
  }
  const freshNoteInteraction = await createNoteInteraction();
  const competingUrl = `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${freshNoteInteraction.id}/wrapup-v1`;
  const competingResponses = await Promise.all(
    ['first', 'second'].map((note) =>
      fetch(competingUrl, {
        method: 'POST',
        headers: noteHeaders,
        body: JSON.stringify({ disposition: 'FOLLOW_UP_REQUIRED', commandId: randomUUID(), note }),
      }),
    ),
  );
  assert.deepEqual(competingResponses.map((response) => response.status).sort(), [200, 409]);
  assert.equal(
    await owner.commandReceipt.count({ where: { resourceId: freshNoteInteraction.id } }),
    1,
  );
  assert.equal(
    await owner.interactionEvent.count({ where: { interactionId: freshNoteInteraction.id } }),
    1,
  );

  for (const table of [
    'interaction_wrapup_results',
    'interaction_events',
    'agent_state_logs',
    'command_receipts',
  ]) {
    const rollbackInteraction = await createNoteInteraction();
    const stateLogCount = await owner.agentStateLog.count({ where: { tenantId: tenantAId } });
    await owner.$executeRawUnsafe(
      `CREATE FUNCTION v700_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${tenantAId}'::uuid THEN RAISE EXCEPTION 'WRAPUP_TEST_FAILURE'; END IF; RETURN NEW; END $$`,
    );
    await owner.$executeRawUnsafe(
      `CREATE TRIGGER v700_fail_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION v700_fail_write()`,
    );
    try {
      const failedSave = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/workspace/agent/interactions/${rollbackInteraction.id}/wrapup-v1`,
        {
          method: 'POST',
          headers: noteHeaders,
          body: JSON.stringify({
            disposition: 'CUSTOMER_ASSISTED',
            commandId: randomUUID(),
            note: 'private rollback note',
          }),
        },
      );
      assert.equal(failedSave.status, 500);
      assert.equal((await failedSave.text()).includes('private rollback note'), false);
      assert.equal(
        (await owner.interaction.findUniqueOrThrow({ where: { id: rollbackInteraction.id } }))
          .state,
        'WRAPUP',
      );
      assert.equal(
        await owner.interactionWrapupResult.count({
          where: { interactionId: rollbackInteraction.id },
        }),
        0,
      );
      assert.equal(
        await owner.interactionEvent.count({ where: { interactionId: rollbackInteraction.id } }),
        0,
      );
      assert.equal(
        await owner.commandReceipt.count({ where: { resourceId: rollbackInteraction.id } }),
        0,
      );
      assert.equal(
        await owner.agentStateLog.count({ where: { tenantId: tenantAId } }),
        stateLogCount,
      );
    } finally {
      await owner.$executeRawUnsafe(`DROP TRIGGER v700_fail_write ON ${table}`);
      await owner.$executeRawUnsafe('DROP FUNCTION v700_fail_write()');
    }
  }

  const historyIds = Array.from({ length: 4 }, () => randomUUID())
    .sort()
    .reverse();
  const historyTime = new Date('2027-01-01T12:00:00.000Z');
  await owner.interaction.createMany({
    data: historyIds.map((id) => ({
      id,
      tenantId: tenantAId,
      agentId: agentAId,
      channel: 'VOICE' as const,
      direction: 'INBOUND' as const,
      state: 'COMPLETED' as const,
      wrapUpCode: 'CUSTOMER_ASSISTED',
      queuedAt: new Date('2026-12-31T12:00:00.000Z'),
      endedAt: historyTime,
      metadata: { caller: 'must-not-appear-in-history' },
    })),
  });
  await owner.interactionEvent.createMany({
    data: [
      {
        tenantId: tenantAId,
        interactionId: historyIds[0]!,
        type: 'interaction.wrapup_completed',
        createdAt: historyTime,
      },
      {
        tenantId: tenantAId,
        interactionId: historyIds[0]!,
        type: 'interaction.wrapup_completed',
        createdAt: new Date('2028-01-01T12:00:00.000Z'),
      },
    ],
  });
  const historyUrl = `http://127.0.0.1:${address.port}/api/v1/workspace/agent/history`;
  const emailHistoryId = randomUUID();
  const queuedFallbackId = randomUUID();
  await owner.interaction.createMany({
    data: [
      {
        id: emailHistoryId,
        tenantId: tenantAId,
        agentId: agentAId,
        channel: 'EMAIL',
        direction: 'INBOUND',
        state: 'COMPLETED',
        queuedAt: new Date('2029-01-01T00:00:00.000Z'),
      },
      {
        id: queuedFallbackId,
        tenantId: tenantAId,
        agentId: agentAId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'COMPLETED',
        queuedAt: new Date('2026-12-30T00:00:00.000Z'),
      },
    ],
  });
  const logsBeforeHistory = await owner.agentStateLog.count({ where: { tenantId: tenantAId } });
  const resultsBeforeHistory = await owner.interactionWrapupResult.count({
    where: { tenantId: tenantAId },
  });
  const firstHistory = await fetch(`${historyUrl}?limit=2`, { headers: noteHeaders });
  assert.equal(firstHistory.status, 200);
  assert.equal(firstHistory.headers.get('cache-control'), 'no-store');
  const firstPage = (await firstHistory.json()) as HistoryPage;
  assert.deepEqual(
    firstPage.items.map((item: { interactionId: string }) => item.interactionId),
    historyIds.slice(0, 2),
  );
  assert.equal(firstPage.items[0].recordedAt, historyTime.toISOString());
  assert.equal(firstPage.items[0].recordedAtSource, 'LEGACY_EVENT');
  assert.equal(firstPage.items[0].legacy, true);
  assert.equal(firstPage.items[1].recordedAtSource, 'LEGACY_FALLBACK');
  assert.equal(firstPage.items[1].startedAt, '2026-12-31T12:00:00.000Z');
  assert.equal(JSON.stringify(firstPage).includes('must-not-appear-in-history'), false);
  for (const item of firstPage.items) {
    assert.equal(Object.hasOwn(item, 'note'), false);
    assert.equal(Object.hasOwn(item, 'caller'), false);
    assert.equal(Object.hasOwn(item, 'contact'), false);
  }
  const secondPage = (await (
    await fetch(`${historyUrl}?limit=2&cursor=${firstPage.nextCursor}`, { headers: noteHeaders })
  ).json()) as HistoryPage;
  assert.deepEqual(
    secondPage.items.map((item: { interactionId: string }) => item.interactionId),
    historyIds.slice(2),
  );
  for (const limit of ['0', '101', '-1', '1.5', 'no', '']) {
    const rejected = await fetch(`${historyUrl}?limit=${limit}`, { headers: noteHeaders });
    assert.equal(rejected.status, 400);
    assert.equal(((await rejected.json()) as { code: string }).code, 'INVALID_LIMIT');
  }
  for (const cursor of ['', 'not-json', 'a'.repeat(2049)]) {
    const rejected = await fetch(`${historyUrl}?cursor=${cursor}`, { headers: noteHeaders });
    assert.equal(rejected.status, 400);
    assert.equal(((await rejected.json()) as { code: string }).code, 'INVALID_CURSOR');
  }
  const crossed = await fetch(`${historyUrl}?cursor=${firstPage.nextCursor}`, {
    headers: { authorization: 'Bearer agent-b-token' },
  });
  assert.equal(crossed.status, 400);
  assert.equal(((await crossed.json()) as { code: string }).code, 'INVALID_CURSOR');
  const otherAgentCursor = await fetch(`${historyUrl}?cursor=${firstPage.nextCursor}`, {
    headers: { authorization: 'Bearer other-agent-a-token' },
  });
  assert.equal(otherAgentCursor.status, 400);
  const forged = JSON.parse(Buffer.from(firstPage.nextCursor!, 'base64url').toString('utf8'));
  forged.userId = otherAgentAId;
  const forgedResponse = await fetch(
    `${historyUrl}?cursor=${Buffer.from(JSON.stringify(forged)).toString('base64url')}`,
    { headers: { authorization: 'Bearer other-agent-a-token' } },
  );
  assert.equal(forgedResponse.status, 200);
  assert.deepEqual(((await forgedResponse.json()) as HistoryPage).items, []);
  for (const change of [{ role: 'SUPERVISOR' as const }, { isActive: false }]) {
    await owner.user.update({ where: { id: agentAId }, data: change });
    assert.equal((await fetch(historyUrl, { headers: noteHeaders })).status, 403);
    await owner.user.update({ where: { id: agentAId }, data: { role: 'AGENT', isActive: true } });
  }
  const allHistory = (await (
    await fetch(historyUrl, { headers: noteHeaders })
  ).json()) as HistoryPage;
  assert.ok(
    allHistory.items.some(
      (item: { interactionId: string; recordedAtSource: string }) =>
        item.interactionId === noteInteractionId && item.recordedAtSource === 'SERVER_COMMIT',
    ),
  );
  assert.equal(
    allHistory.items.some(
      (item: { interactionId: string }) => item.interactionId === interactionBId,
    ),
    false,
  );
  assert.equal(
    allHistory.items.some((item) => item.interactionId === emailHistoryId),
    false,
  );
  assert.deepEqual(
    allHistory.items.find((item) => item.interactionId === queuedFallbackId)?.recordedAt,
    '2026-12-30T00:00:00.000Z',
  );
  assert.equal((await fetch(`${historyUrl}?limit=100`, { headers: noteHeaders })).status, 200);
  assert.equal(
    await owner.agentStateLog.count({ where: { tenantId: tenantAId } }),
    logsBeforeHistory,
  );
  assert.equal(
    await owner.interactionWrapupResult.count({ where: { tenantId: tenantAId } }),
    resultsBeforeHistory,
  );
  assert.equal(leaseRequests.length, 0);

  // #964 my-work summary counts from the same definition as the list, and excludes work of other Agents/tenants
  await owner.tenantSettings.create({
    data: {
      tenantId: tenantAId,
      locale: 'th-TH',
      timezone: 'Asia/Bangkok',
      bootstrapTemplateVersion: 'fixture-v1',
      bootstrapTemplateDigest: 'a'.repeat(64),
      provisioningRequestId: randomUUID(),
    },
  });
  const talkId = randomUUID();
  await owner.interaction.createMany({
    data: [
      {
        id: talkId,
        tenantId: tenantAId,
        agentId: agentAId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'COMPLETED',
        wrapUpCode: 'FOLLOW_UP_REQUIRED',
        queuedAt: new Date('2026-06-01T10:55:00.000Z'),
        answeredAt: new Date('2026-06-01T10:58:00.000Z'),
        endedAt: new Date('2026-06-01T11:00:30.000Z'),
      },
      {
        id: randomUUID(),
        tenantId: tenantAId,
        agentId: otherAgentAId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'COMPLETED',
        wrapUpCode: 'CUSTOMER_ASSISTED',
        queuedAt: new Date('2027-01-01T10:00:00.000Z'),
        endedAt: new Date('2027-01-01T10:30:00.000Z'),
      },
      {
        id: randomUUID(),
        tenantId: tenantBId,
        agentId: agentBId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'COMPLETED',
        wrapUpCode: 'CUSTOMER_ASSISTED',
        queuedAt: new Date('2027-01-01T10:00:00.000Z'),
        endedAt: new Date('2027-01-01T10:30:00.000Z'),
      },
    ],
  });
  type Summary = {
    period: { key: string; from: string | null; to: string | null; timeZone: string };
    completed: number;
    talk: { averageSeconds: number | null; measuredCount: number };
    byDisposition: { disposition: string | null; count: number }[];
  };
  const summaryUrl = `${historyUrl}/summary`;
  const listAll = async (query: string) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (await (
        await fetch(`${historyUrl}?limit=2${query}${cursor ? `&cursor=${cursor}` : ''}`, {
          headers: noteHeaders,
        })
      ).json()) as HistoryPage;
      ids.push(...page.items.map((item) => item.interactionId));
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  };
  const allSummaryResponse = await fetch(`${summaryUrl}?period=all`, { headers: noteHeaders });
  assert.equal(allSummaryResponse.status, 200);
  assert.equal(allSummaryResponse.headers.get('cache-control'), 'no-store');
  const allSummary = (await allSummaryResponse.json()) as Summary;
  assert.equal(allSummary.period.key, 'all');
  assert.equal(allSummary.period.from, null);
  assert.equal(allSummary.period.timeZone, 'Asia/Bangkok');
  // every period ends at the as-of time — fixture work recorded in the future (2027) is not counted
  assert.ok(allSummary.period.to && new Date(allSummary.period.to) <= new Date());
  const asOf = `&to=${allSummary.period.to}`;
  const everyId = await listAll(asOf);
  assert.equal(allSummary.completed, everyId.length);
  assert.ok(everyId.includes(talkId));
  assert.equal(
    everyId.some((id) => (historyIds as string[]).includes(id)),
    false,
  );
  assert.deepEqual(allSummary.talk, { averageSeconds: 150, measuredCount: 1 });
  for (const group of allSummary.byDisposition) {
    const query = `${asOf}&disposition=${encodeURIComponent(group.disposition ?? '__none__')}`;
    assert.equal((await listAll(query)).length, group.count, query);
  }
  assert.equal(
    allSummary.byDisposition.reduce((total, group) => total + group.count, 0),
    allSummary.completed,
  );
  const assisted = await listAll('&disposition=CUSTOMER_ASSISTED');
  assert.ok(historyIds.every((id) => assisted.includes(id)));
  assert.deepEqual(await listAll('&disposition=__none__'), [queuedFallbackId]);

  const windowQuery = '&from=2027-01-01T00:00:00.000Z&to=2027-01-02T00:00:00.000Z';
  assert.deepEqual((await listAll(windowQuery)).sort(), [...historyIds].sort());
  assert.deepEqual(
    await listAll(
      '&from=2026-06-01T00:00:00.000Z&to=2026-06-02T00:00:00.000Z&disposition=FOLLOW_UP_REQUIRED',
    ),
    [talkId],
  );
  const filteredFirst = (await (
    await fetch(`${historyUrl}?limit=2${windowQuery}`, { headers: noteHeaders })
  ).json()) as HistoryPage;
  const mismatchedCursor = await fetch(`${historyUrl}?limit=2&cursor=${filteredFirst.nextCursor}`, {
    headers: noteHeaders,
  });
  assert.equal(mismatchedCursor.status, 400);
  assert.equal(((await mismatchedCursor.json()) as { code: string }).code, 'INVALID_CURSOR');
  // a cursor v1 from before #964 is still usable when there is no filter
  const legacyCursor = Buffer.from(
    JSON.stringify({
      version: 1,
      tenantId: tenantAId,
      userId: agentAId,
      recordedAt: '2027-01-01T12:00:00.000Z',
      interactionId: historyIds[1],
    }),
  ).toString('base64url');
  const legacyPage = await fetch(`${historyUrl}?limit=2&cursor=${legacyCursor}`, {
    headers: noteHeaders,
  });
  assert.equal(legacyPage.status, 200);
  assert.deepEqual(
    ((await legacyPage.json()) as HistoryPage).items.map((item) => item.interactionId),
    historyIds.slice(2),
  );
  assert.equal(
    (await fetch(`${historyUrl}?cursor=${legacyCursor}${windowQuery}`, { headers: noteHeaders }))
      .status,
    400,
  );

  const today = (await (
    await fetch(`${summaryUrl}?period=today`, { headers: noteHeaders })
  ).json()) as Summary;
  assert.equal(today.period.timeZone, 'Asia/Bangkok');
  assert.ok(today.period.from && today.period.to);
  const todayIds = await listAll(`&from=${today.period.from}&to=${today.period.to}`);
  assert.equal(today.completed, todayIds.length);
  const noteRecordedAt = allHistory.items.find(
    (item) => item.interactionId === noteInteractionId,
  )?.recordedAt;
  // work recorded before Bangkok midnight is not in "today" if the test runs across midnight
  if (noteRecordedAt && noteRecordedAt >= today.period.from)
    assert.ok(todayIds.includes(noteInteractionId));
  assert.equal(todayIds.includes(talkId), false);

  for (const [query, expected] of [
    ['period=week', 'INVALID_PERIOD'],
    ['period=', 'INVALID_PERIOD'],
  ] as const) {
    const rejected = await fetch(`${summaryUrl}?${query}`, { headers: noteHeaders });
    assert.equal(rejected.status, 400);
    assert.equal(((await rejected.json()) as { code: string }).code, expected);
  }
  for (const [query, expected] of [
    ['from=yesterday', 'INVALID_FROM'],
    ['to=2027-01-01', 'INVALID_TO'],
    ['from=2027-01-02T00:00:00.000Z&to=2027-01-01T00:00:00.000Z', 'INVALID_RANGE'],
    ['disposition=', 'INVALID_DISPOSITION'],
  ] as const) {
    const rejected = await fetch(`${historyUrl}?${query}`, { headers: noteHeaders });
    assert.equal(rejected.status, 400, query);
    assert.equal(((await rejected.json()) as { code: string }).code, expected);
  }
  const agentBSummary = (await (
    await fetch(`${summaryUrl}?period=all`, { headers: { authorization: 'Bearer agent-b-token' } })
  ).json()) as Summary;
  assert.equal(agentBSummary.period.timeZone, 'UTC');
  const agentBList = (await (
    await fetch(`${historyUrl}?limit=100&to=${agentBSummary.period.to}`, {
      headers: { authorization: 'Bearer agent-b-token' },
    })
  ).json()) as HistoryPage;
  assert.equal(agentBSummary.completed, agentBList.items.length);
  assert.equal(
    agentBList.items.some((item) => everyId.includes(item.interactionId)),
    false,
  );
  await owner.user.update({ where: { id: agentAId }, data: { role: 'SUPERVISOR' } });
  assert.equal((await fetch(summaryUrl, { headers: noteHeaders })).status, 403);
  await owner.user.update({ where: { id: agentAId }, data: { role: 'AGENT' } });

  const credentialsResponse = await fetch(
    `http://127.0.0.1:${address.port}/api/v1/workspace/agent/sip-credentials?tenantId=${tenantBId}&telephonyNodeId=fs-a`,
    {
      headers: {
        authorization: 'Bearer agent-a-token',
        'x-work-session-lease-id': sipLeaseId,
      },
    },
  );
  assert.equal(credentialsResponse.status, 200, await credentialsResponse.clone().text());
  assert.deepEqual(await credentialsResponse.json(), {
    leaseId: sipLeaseId,
    extension: '5200',
    authorizationUsername: '5200',
    authorizationPassword: 'one-time-sip-secret',
    sipDomain: `${tenantAId}.agent.test`,
    wssUrl: 'wss://fs-b.voice.test:7443',
    telephonyNodeId: 'fs-b',
    iceServers: [{ urls: ['turn:turn.voice.test:3478'] }],
    expiresAt: '2026-09-06T10:15:00.000Z',
  });
  assert.deepEqual(leaseRequests, [
    {
      tenantId: tenantAId,
      userId: agentAId,
      workSessionLeaseId: sipLeaseId,
      // #1100: the browser may hold the audio only while no voice device is attached
      voiceDeviceId: null,
    },
  ]);
});
