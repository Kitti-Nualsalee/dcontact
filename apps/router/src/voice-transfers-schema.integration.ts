import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';

/** T1a (#1267, ADR-043): what the database itself guarantees about a transferred call, through the application role */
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
after(async () => {
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

type Tx = Prisma.TransactionClient;

/** as the managed voice runtime: the only writer of calls and transfers */
function asRuntime<T>(tenantId: string, run: (tx: Tx) => Promise<T>) {
  return withTenantDatabaseTransaction(application, tenantId, async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.voice_managed_runtime','1',true)`;
    return run(tx);
  });
}

const NODE = 'fs-transfer';

async function setup() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Transfers',
      slug: `transfer-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Care' } });
  const queues = [randomUUID(), randomUUID()];
  for (const id of queues)
    await owner.queue.create({
      data: {
        id,
        tenantId,
        teamId,
        name: id,
        channels: ['VOICE'],
        voiceConfigVersion: 1,
        voiceWrapupPolicy: 'VOICE_NOTE_V1',
      },
    });
  const agents = [randomUUID(), randomUUID(), randomUUID()];
  for (const [index, id] of agents.entries())
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role: 'AGENT',
        displayName: 'Agent',
        email: `${id}@test.invalid`,
        passwordHash: 'unused',
        extension: `100${index}`,
      },
    });
  return {
    tenantId,
    queueId: queues[0]!,
    targetQueueId: queues[1]!,
    agentId: agents[0]!,
    secondId: agents[1]!,
    thirdId: agents[2]!,
  };
}
type Context = Awaited<ReturnType<typeof setup>>;

/** a managed call, or the segment after `from`, which ends as TRANSFERRED */
async function call(
  context: Context,
  values: { from?: string; segment?: number; phase?: string | null; callUuid?: string } = {},
) {
  return asRuntime(context.tenantId, async (tx) => {
    const key = { tenantId: context.tenantId, interactionId: values.from ?? randomUUID() };
    const before = values.from
      ? await tx.voiceManagedCall.update({
          where: { tenantId_interactionId: key },
          data: { terminalReason: 'TRANSFERRED' },
        })
      : null;
    const callUuid = values.callUuid ?? before?.callUuid ?? randomUUID();
    const segment = values.segment ?? (values.from ? 2 : 1);
    const interaction = await tx.interaction.create({
      data: {
        tenantId: context.tenantId,
        queueId: context.queueId,
        channel: 'VOICE',
        direction: 'INBOUND',
        externalId: segment > 1 ? null : callUuid,
        transferredFromInteractionId: values.from ?? null,
      },
    });
    const phase = values.phase === undefined ? (values.from ? 'TRANSFERRED' : null) : values.phase;
    await tx.$executeRaw`
      INSERT INTO voice_managed_calls (tenant_id, interaction_id, telephony_node_id, call_uuid, first_queue_entered_at,
        preanswer_deadline, segment, flow_phase)
      SELECT ${context.tenantId}::uuid, ${interaction.id}::uuid, ${NODE}, ${callUuid}, stamp,
        stamp + interval '60 seconds', ${segment}, ${phase} FROM (SELECT clock_timestamp() AS stamp) entered`;
    return { id: interaction.id, callUuid };
  });
}

function request(
  context: Context,
  fromInteractionId: string,
  values: Partial<Prisma.VoiceTransferUncheckedCreateInput> = {},
) {
  return asRuntime(context.tenantId, (tx) =>
    tx.voiceTransfer.create({
      data: {
        tenantId: context.tenantId,
        id: randomUUID(),
        fromInteractionId,
        kind: 'QUEUE',
        requestedByAgentId: context.agentId,
        ...(values.kind === 'CONSULT'
          ? { targetAgentId: context.secondId }
          : { targetQueueId: context.targetQueueId }),
        ...values,
      },
    }),
  );
}

function update(
  context: Context,
  id: string,
  data: Prisma.VoiceTransferUncheckedUpdateInput,
): Promise<{ status: string; endedAt: Date | null }> {
  return asRuntime(context.tenantId, (tx) =>
    tx.voiceTransfer.update({
      where: { tenantId_id: { tenantId: context.tenantId, id } },
      data,
      select: { status: true, endedAt: true },
    }),
  );
}

const held = () => ({ customerHeldAt: new Date() });
const ringing = () => ({
  ...held(),
  status: 'RINGING',
  consultExtension: '1001',
  consultLegUuid: randomUUID(),
  consultExpiresAt: new Date(Date.now() + 20_000),
});

test('a queue transfer completes once, with the work that follows it', async () => {
  const context = await setup();
  const first = await call(context);
  const transfer = await request(context, first.id, { note: 'Wants a refund' });
  assert.equal(transfer.status, 'REQUESTED');
  assert.equal(transfer.endedAt, null);
  // a second request for the same work waits for the first
  await assert.rejects(
    request(context, first.id),
    /voice_transfers_open_work_key|Unique constraint/,
  );
  // the hold is written with the step it makes possible
  await assert.rejects(update(context, transfer.id, held()), /voice_transfers_held_check/);
  // not before the customer is held, and not without new work
  await assert.rejects(update(context, transfer.id, { status: 'COMPLETED' }), /voice_transfers_/);
  const stranger = await call(context);
  await assert.rejects(
    update(context, transfer.id, {
      ...held(),
      status: 'COMPLETED',
      newInteractionId: stranger.id,
    }),
    /VOICE_TRANSFER_WORK_MISMATCH/,
  );
  const next = await call(context, { from: first.id });
  const done = await update(context, transfer.id, {
    ...held(),
    status: 'COMPLETED',
    newInteractionId: next.id,
  });
  assert.equal(done.status, 'COMPLETED');
  assert.notEqual(done.endedAt, null);
  await assert.rejects(
    update(context, transfer.id, { status: 'FAILED' }),
    /VOICE_TRANSFER_IMMUTABLE/,
  );
  // the note may still be erased
  await update(context, transfer.id, { note: null });
  // work is handed on at most once
  await assert.rejects(
    call(context, { from: first.id }),
    /interactions_transferred_from_key|Unique constraint/,
  );
});

test('a consult follows the state table', async () => {
  const context = await setup();
  const first = await call(context);
  const consult = await request(context, first.id, { kind: 'CONSULT' });
  await assert.rejects(update(context, consult.id, { ...held(), status: 'TALKING' }), /TRANSITION/);
  // ringing needs the leg of the second Agent
  await assert.rejects(
    update(context, consult.id, { ...held(), status: 'RINGING' }),
    /voice_transfers_leg_check/,
  );
  await update(context, consult.id, ringing());
  await assert.rejects(
    update(context, consult.id, { consultLegUuid: randomUUID() }),
    /VOICE_TRANSFER_IMMUTABLE/,
  );
  await update(context, consult.id, { status: 'TALKING' });
  await assert.rejects(
    update(context, consult.id, { status: 'RETURNING' }),
    /voice_transfers_reason_status_check/,
  );
  await update(context, consult.id, { status: 'COMPLETING' });
  // the second Agent could not be joined: back to the first
  await update(context, consult.id, { status: 'RETURNING', reason: 'BRIDGE_FAILED' });
  await assert.rejects(
    update(context, consult.id, { status: 'RETURNED', reason: 'NO_ANSWER' }),
    /VOICE_TRANSFER_IMMUTABLE/,
  );
  const back = await update(context, consult.id, { status: 'RETURNED' });
  assert.notEqual(back.endedAt, null);
  // the Agent may try again
  await request(context, first.id, { kind: 'CONSULT', targetAgentId: context.thirdId });
});

test('a second Agent is held by one request at a time; nobody consults themselves', async () => {
  const context = await setup();
  const [first, other] = [await call(context), await call(context)];
  await request(context, first.id, { kind: 'CONSULT' });
  await assert.rejects(
    request(context, other.id, { kind: 'CONSULT', requestedByAgentId: context.thirdId }),
    /voice_transfers_open_agent_key|Unique constraint/,
  );
  await assert.rejects(
    request(context, other.id, { kind: 'CONSULT', targetAgentId: context.agentId }),
    /voice_transfers_target_check/,
  );
});

test('a second Agent is free again as soon as the customer goes back to the first', async () => {
  const context = await setup();
  const [first, other] = [await call(context), await call(context)];
  const consult = await request(context, first.id, { kind: 'CONSULT' });
  await update(context, consult.id, ringing());
  await update(context, consult.id, { status: 'RETURNING', reason: 'NO_ANSWER' });
  await request(context, other.id, { kind: 'CONSULT', requestedByAgentId: context.thirdId });
});

test('deleting work through the application still changes nothing', async () => {
  const context = await setup();
  const chat = await owner.interaction.create({
    data: { tenantId: context.tenantId, channel: 'FACEBOOK', direction: 'INBOUND' },
  });
  await asRuntime(context.tenantId, (tx) => tx.interaction.deleteMany({ where: { id: chat.id } }));
  assert.equal(await owner.interaction.count({ where: { id: chat.id } }), 1);
});

test('a held customer whose Agent left waits in new work; one not held left with the Agent', async () => {
  const context = await setup();
  const first = await call(context);
  const early = await request(context, first.id);
  assert.equal((await update(context, early.id, { status: 'AGENT_LEFT' })).status, 'AGENT_LEFT');
  const second = await call(context);
  const late = await request(context, second.id, { kind: 'CONSULT' });
  await update(context, late.id, ringing());
  await assert.rejects(
    update(context, late.id, { status: 'AGENT_LEFT' }),
    /voice_transfers_new_work_check/,
  );
  const next = await call(context, { from: second.id });
  await update(context, late.id, { status: 'AGENT_LEFT', newInteractionId: next.id });
});

test('a target that is not ready is recorded as failed, with its reason', async () => {
  const context = await setup();
  const first = await call(context);
  await assert.rejects(
    request(context, first.id, { status: 'FAILED' }),
    /voice_transfers_reason_status_check/,
  );
  const failed = await request(context, first.id, { status: 'FAILED', reason: 'TARGET_NOT_READY' });
  assert.notEqual(failed.endedAt, null);
  await request(context, first.id);
});

test('only the managed runtime writes transfers and links work; a tenant sees its own', async () => {
  const [context, stranger] = [await setup(), await setup()];
  const first = await call(context);
  const data = {
    tenantId: context.tenantId,
    id: randomUUID(),
    fromInteractionId: first.id,
    kind: 'QUEUE',
    requestedByAgentId: context.agentId,
    targetQueueId: context.targetQueueId,
  };
  const plain = <T>(tenantId: string, run: (tx: Tx) => Promise<T>) =>
    withTenantDatabaseTransaction(application, tenantId, run);
  await assert.rejects(
    plain(context.tenantId, (tx) => tx.voiceTransfer.create({ data })),
    /VOICE_CONFIG_V1_REQUIRED/,
  );
  await assert.rejects(
    plain(context.tenantId, (tx) =>
      tx.interaction.create({
        data: {
          tenantId: context.tenantId,
          channel: 'VOICE',
          direction: 'INBOUND',
          transferredFromInteractionId: first.id,
        },
      }),
    ),
    /VOICE_CONFIG_V1_REQUIRED/,
  );
  const other = await call(context);
  await assert.rejects(
    asRuntime(context.tenantId, (tx) =>
      tx.interaction.update({
        where: { id: other.id },
        data: { transferredFromInteractionId: first.id },
      }),
    ),
    /MANAGED_RUNTIME_IMMUTABLE/,
  );
  const transfer = await request(context, first.id);
  await assert.rejects(
    asRuntime(context.tenantId, (tx) =>
      tx.voiceTransfer.delete({
        where: { tenantId_id: { tenantId: context.tenantId, id: transfer.id } },
      }),
    ),
    /permission denied/,
  );
  // what was asked for has no UPDATE privilege at all
  await assert.rejects(
    update(context, transfer.id, { targetQueueId: context.queueId }),
    /permission denied/,
  );
  assert.equal(await plain(stranger.tenantId, (tx) => tx.voiceTransfer.count()), 0);
  // a queue, an Agent or a call of another tenant is no target
  await assert.rejects(
    request(context, other.id, { targetQueueId: stranger.targetQueueId }),
    /Foreign key constraint/,
  );
});

test('a later segment is TRANSFERRED, may move to a backup queue once, and keeps its number', async () => {
  const context = await setup();
  const first = await call(context);
  await assert.rejects(
    call(context, { from: first.id, phase: 'QUEUED' }),
    /voice_managed_calls_segment_check/,
  );
  await assert.rejects(
    call(context, { segment: 1, phase: 'TRANSFERRED' }),
    /voice_managed_calls_segment_check/,
  );
  const next = await call(context, { from: first.id });
  const set = (assignment: Prisma.Sql) =>
    asRuntime(
      context.tenantId,
      (tx) => tx.$executeRaw`UPDATE voice_managed_calls SET ${assignment}
        WHERE tenant_id = ${context.tenantId}::uuid AND interaction_id = ${next.id}::uuid`,
    );
  await assert.rejects(set(Prisma.sql`segment = 3`), /MANAGED_RUNTIME_IMMUTABLE/);
  await assert.rejects(
    set(Prisma.sql`preanswer_deadline = preanswer_deadline + interval '1 second'`),
    /MANAGED_RUNTIME_IMMUTABLE/,
  );
  const restart = Prisma.sql`preanswer_deadline = first_queue_entered_at + interval '90 seconds'`;
  await set(Prisma.sql`overflow_from_queue_id = ${context.targetQueueId}::uuid, ${restart}`);
  await assert.rejects(
    set(Prisma.sql`overflow_from_queue_id = ${context.queueId}::uuid`),
    /MANAGED_RUNTIME_IMMUTABLE/,
  );
  // without gaps, and only after the one before it ended: the last segment is the live one
  for (const segment of [3, 4])
    await assert.rejects(
      call(context, { segment, phase: 'TRANSFERRED', callUuid: first.callUuid }),
      /VOICE_CALL_SEGMENT_ORDER/,
    );
  await set(Prisma.sql`terminal_reason = 'CALLER_HANGUP'`);
  await call(context, { segment: 3, phase: 'TRANSFERRED', callUuid: first.callUuid });
});

test('a transfer command names its transfer, an older command has none', async () => {
  const context = await setup();
  const first = await call(context);
  const transfer = await request(context, first.id);
  const command = (commandType: string, transferId: string | null) =>
    asRuntime(context.tenantId, (tx) =>
      tx.voiceManagedCommand.create({
        data: {
          tenantId: context.tenantId,
          id: randomUUID(),
          interactionId: first.id,
          telephonyNodeId: NODE,
          callUuid: first.callUuid,
          commandType,
          transferId,
          payload: {},
        },
      }),
    );
  for (const type of [
    'transfer.hold',
    'consult.create',
    'consult.bridge',
    'transfer.bridge',
    'leg.hangup',
  ]) {
    await command(type, transfer.id);
    await assert.rejects(command(type, null), /voice_managed_commands_transfer_check/);
  }
  await command('call.hangup', null);
  await assert.rejects(
    command('call.hangup', transfer.id),
    /voice_managed_commands_transfer_check/,
  );
});
