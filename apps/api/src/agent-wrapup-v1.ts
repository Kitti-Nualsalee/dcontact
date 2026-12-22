import { readTransferMarks } from './transfer-marks.js';
import { recordPostWrapupState } from './agent-not-ready.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  HttpException,
  InternalServerErrorException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { syncAgentWebchatState } from '@d-contact/router';
import { findActiveAgent } from './active-agent.js';
import { describeBackgroundError } from './background-loop.js';
import { recordDispositionOutcome } from './interaction-outcome-outbox.js';
import { dispositionChoices, wrapupClosesAt } from './dispositions.js';

type Actor = { tenantId: string; userId: string };
const action = 'AGENT_WRAPUP_V1_SUBMIT';
/** AM2.2: how far an Agent's page may be ahead of the limit, and how long the server waits for it
 *  after: a browser wakes a hidden page only once a minute, and its note must still get here */
const EARLY_MS = 2_000;
const GRACE_SEC = 75;
const CLOSE_PER_TENANT = 100;

function uuid(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field });
  }
  return value.toLowerCase();
}

function inputFrom(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED' });
  }
  const input = body as Record<string, unknown>;
  if (
    Object.keys(input).some(
      (key) => !['disposition', 'dispositionId', 'note', 'commandId', 'timedOut'].includes(key),
    )
  ) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED' });
  }
  // #AM3: the legacy body names an outcome kind; the current one names a tenant disposition, or
  // nothing when the queue makes the choice optional (its default applies)
  if (input.disposition !== undefined && input.dispositionId !== undefined) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'dispositionId' });
  }
  if (
    input.disposition !== undefined &&
    input.disposition !== 'CUSTOMER_ASSISTED' &&
    input.disposition !== 'FOLLOW_UP_REQUIRED'
  ) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'disposition' });
  }
  const dispositionId =
    input.dispositionId === undefined ? null : uuid(input.dispositionId, 'dispositionId');
  if (
    typeof input.note !== 'string' ||
    /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
      input.note,
    )
  ) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'note' });
  }
  const note = input.note.replace(/\r\n/g, '\n').trim();
  // AM2.2: the time limit of the queue passed; what the Agent had so far is saved, also without a note
  if (input.timedOut !== undefined && input.timedOut !== true)
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'timedOut' });
  const timedOut = input.timedOut === true;
  if ([...note].length < (timedOut ? 0 : 1) || [...note].length > 2000) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'note' });
  }
  return {
    disposition: (input.disposition ?? null) as 'CUSTOMER_ASSISTED' | 'FOLLOW_UP_REQUIRED' | null,
    dispositionId,
    note,
    timedOut,
    commandId: uuid(input.commandId, 'commandId'),
  };
}

async function authorize(
  transaction: Prisma.TransactionClient,
  actor: Actor,
  interactionId: string,
) {
  const agent = await findActiveAgent(transaction, actor);
  if (!agent) throw new ForbiddenException({ code: 'AGENT_REQUIRED' });
  const interaction = await transaction.interaction.findFirst({
    where: {
      id: interactionId,
      tenantId: actor.tenantId,
      agentId: actor.userId,
      // #1044 a chat is closed with the same disposition + note as a call
      channel: { in: ['VOICE', 'WEBCHAT', 'LINE'] },
    },
    select: {
      id: true,
      channel: true,
      contactId: true,
      state: true,
      voiceWrapupPolicy: true,
      wrapUpCode: true,
      queueId: true,
      endedAt: true,
      queuedAt: true,
    },
  });
  if (!interaction) throw new NotFoundException({ code: 'INTERACTION_NOT_FOUND' });
  return interaction;
}

async function committedResult(
  transaction: Prisma.TransactionClient,
  actor: Actor,
  interactionId: string,
) {
  const result = await transaction.interactionWrapupResult.findFirst({
    where: { tenantId: actor.tenantId, ownerAgentId: actor.userId, interactionId },
  });
  if (!result) throw new ConflictException({ code: 'RESULT_NOT_COMMITTED' });
  return {
    interactionId: result.interactionId,
    policyVersion: result.policyVersion,
    state: 'COMPLETED' as const,
    disposition: result.disposition,
    // #AM3: the tenant disposition as it read when recorded; null on the legacy path
    dispositionId: result.dispositionId,
    dispositionCode: result.dispositionCode,
    dispositionName:
      result.dispositionNameTh !== null && result.dispositionNameEn !== null
        ? { th: result.dispositionNameTh, en: result.dispositionNameEn }
        : null,
    note: result.note,
    // AM2.2: closed by the time limit of the queue; absent from every other result
    ...(result.autoClosed ? { autoClosed: true as const } : {}),
    recordedAt: result.recordedAt.toISOString(),
    recordedAtSource: 'SERVER_COMMIT' as const,
    legacy: false as const,
  };
}

export interface WrapupOptions {
  emitOutcome?: boolean;
  /**
   * #AM3: the event also names the tenant disposition (`DISPOSITIONS=on`). Off, it carries the kind
   * only, so an outcome consumer built before AM3 never sees the new field.
   */
  dispositionCodes?: boolean;
}

export async function saveAgentWrapup(
  database: PrismaClient,
  actor: Actor,
  resourceId: string,
  body: unknown,
  /** #1067: write the `interaction.outcome_recorded` outbox row with the result (deployment flag) */
  options: WrapupOptions = {},
) {
  const interactionId = uuid(resourceId, 'interactionId');
  const input = inputFrom(body);
  const payloadDigest = createHash('sha256')
    .update(
      JSON.stringify([
        1,
        actor.tenantId.toLowerCase(),
        actor.userId.toLowerCase(),
        interactionId,
        input.disposition,
        input.note,
        // #AM3: appended only when present, so a legacy body keeps its digest
        ...(input.dispositionId || input.disposition === null ? [input.dispositionId] : []),
        ...(input.timedOut ? ['timedOut'] : []),
      ]),
      'utf8',
    )
    .digest('hex');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (transaction) => {
    await transaction.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${actor.tenantId}:${input.commandId}`}, 0))`,
    );
    await transaction.$queryRaw(
      Prisma.sql`SELECT id FROM users WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${actor.userId}::uuid FOR NO KEY UPDATE`,
    );
    await transaction.$queryRaw(
      Prisma.sql`SELECT id FROM interactions WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${interactionId}::uuid AND agent_id = ${actor.userId}::uuid FOR UPDATE`,
    );
    const interaction = await authorize(transaction, actor, interactionId);
    const receipt = await transaction.commandReceipt.findUnique({
      where: { tenantId_commandId: { tenantId: actor.tenantId, commandId: input.commandId } },
    });
    if (receipt) {
      if (
        receipt.actorUserId !== actor.userId ||
        receipt.action !== action ||
        receipt.resourceId !== interactionId
      ) {
        throw new ConflictException({ code: 'COMMAND_ID_REUSED' });
      }
      if (receipt.payloadDigest !== payloadDigest)
        throw new ConflictException({ code: 'COMMAND_PAYLOAD_MISMATCH' });
      return committedResult(transaction, actor, interactionId);
    }
    if (interaction.voiceWrapupPolicy !== 'VOICE_NOTE_V1')
      throw new ConflictException({ code: 'WRAPUP_POLICY_MISMATCH' });
    if (interaction.state === 'COMPLETED')
      throw new ConflictException({ code: 'INTERACTION_ALREADY_COMPLETED' });
    if (interaction.state !== 'WRAPUP')
      throw new ConflictException({ code: 'INTERACTION_NOT_IN_WRAPUP' });
    const chosen = await resolveDisposition(
      transaction,
      actor.tenantId,
      interaction.queueId,
      input,
    );
    if (input.timedOut) await requireLimitPassed(transaction, actor.tenantId, interaction);
    const result = await commitWrapup(
      transaction,
      actor,
      interaction,
      { ...input, chosen, autoClosed: input.timedOut },
      options,
    );
    const {
      note: omittedNote,
      legacy: omittedLegacy,
      recordedAtSource: omittedSource,
      ...summary
    } = result;
    await transaction.commandReceipt.create({
      data: {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        commandId: input.commandId,
        resourceId: interactionId,
        action,
        payloadDigest,
        result: summary,
      },
    });
    await transaction.$executeRaw`SET CONSTRAINTS interactions_wrapup_result_guard, wrapup_result_interaction_guard IMMEDIATE`;
    return result;
  }).catch((error: unknown) => {
    if (error instanceof HttpException) throw error;
    throw new InternalServerErrorException({ code: 'WRAPUP_SAVE_FAILED' });
  });
}

type WrapupWork = Awaited<ReturnType<typeof authorize>>;

/** Records the result of work in WRAPUP and frees the Agent. The caller holds the user and interaction locks. */
async function commitWrapup(
  transaction: Prisma.TransactionClient,
  actor: Actor,
  interaction: WrapupWork,
  work: {
    chosen: Awaited<ReturnType<typeof resolveDisposition>>;
    note: string;
    commandId: string;
    autoClosed: boolean;
    /** closed by the server: no Agent is there, and nobody chose this outcome */
    absent?: boolean;
  },
  options: WrapupOptions,
) {
  const interactionId = interaction.id;
  await transaction.interactionWrapupResult.create({
    data: {
      tenantId: actor.tenantId,
      ownerAgentId: actor.userId,
      interactionId,
      autoClosed: work.autoClosed,
      policyVersion: 1,
      disposition: work.chosen.kind,
      note: work.note,
      commandId: work.commandId,
      ...(work.chosen.snapshot
        ? {
            dispositionId: work.chosen.snapshot.id,
            dispositionCode: work.chosen.snapshot.code,
            dispositionNameTh: work.chosen.snapshot.name.th,
            dispositionNameEn: work.chosen.snapshot.name.en,
          }
        : {}),
    },
  });
  await transaction.interaction.update({
    where: { id: interactionId },
    data: { state: 'COMPLETED', wrapUpCode: work.chosen.kind },
  });
  await transaction.interactionEvent.create({
    data: {
      tenantId: actor.tenantId,
      interactionId,
      type: 'interaction.wrapup_completed',
      payload: {
        disposition: work.chosen.kind,
        ...(work.chosen.snapshot ? { dispositionCode: work.chosen.snapshot.code } : {}),
        commandId: work.commandId,
        ...(work.autoClosed ? { autoClosed: true } : {}),
      },
    },
  });
  // #1044 an Agent may still hold other chats: the state follows what is left in hand, and the
  // after-work state applies once the last chat is done
  if (interaction.channel === 'WEBCHAT' || interaction.channel === 'LINE')
    await syncAgentWebchatState(transaction, actor.tenantId, actor.userId, {
      workCompleted: true,
      interactionId,
    });
  else
    await recordPostWrapupState(
      transaction,
      actor.tenantId,
      actor.userId,
      work.absent,
      interactionId,
    );
  const result = await committedResult(transaction, actor, interactionId);
  // Journeys act on an outcome, so one that nobody chose is not announced
  if (options.emitOutcome && !work.absent)
    await recordDispositionOutcome(transaction, {
      tenantId: actor.tenantId,
      interactionId,
      contactId: interaction.contactId,
      disposition: work.chosen.kind,
      ...(work.chosen.snapshot && options.dispositionCodes
        ? { dispositionCode: work.chosen.snapshot.code }
        : {}),
      commandId: work.commandId,
      recordedAt: new Date(result.recordedAt),
    });
  return result;
}

/** An Agent's page may say the limit passed only when it did, give or take the trip to the server. */
async function requireLimitPassed(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  interaction: WrapupWork,
) {
  const closesAt = await wrapupClosesAt(transaction, tenantId, interaction);
  if (!closesAt || Date.now() < closesAt.getTime() - EARLY_MS)
    throw new ConflictException({ code: 'WRAPUP_LIMIT_NOT_REACHED' });
}

const overdue = (tenantId: string) => Prisma.sql`
  FROM interactions i
  JOIN queue_disposition_settings s ON s.tenant_id = i.tenant_id AND s.queue_id = i.queue_id
  JOIN users u ON u.tenant_id = i.tenant_id AND u.id = i.agent_id AND u.is_active
  WHERE i.tenant_id = ${tenantId}::uuid AND i.state = 'WRAPUP' AND i.channel = 'VOICE'
    AND i.voice_wrapup_policy = 'VOICE_NOTE_V1' AND s.wrapup_limit_sec IS NOT NULL
    AND i.ended_at >= s.updated_at
    AND i.ended_at < now() - (s.wrapup_limit_sec + ${GRACE_SEC}::int) * interval '1 second'`;

/** The calls whose Agent did not record them in time, the longest overdue first. */
export async function overdueWrapups(database: PrismaClient, tenantId: string): Promise<string[]> {
  return withTenantDatabaseTransaction(database, tenantId, async (transaction) =>
    (
      await transaction.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT i.id ${overdue(tenantId)} ORDER BY i.ended_at, i.id LIMIT ${CLOSE_PER_TENANT}`,
      )
    ).map((row) => row.id),
  );
}

/**
 * AM2.2: closes one overdue call with the default disposition of its queue. The Agent's own page saves what was
 * typed when the time is up, so this waits longer than the limit and only meets work whose page is closed or
 * offline. Returns whether this round closed it.
 */
export async function closeOverdueWrapup(
  database: PrismaClient,
  tenantId: string,
  interactionId: string,
  options: WrapupOptions = {},
): Promise<boolean> {
  return withTenantDatabaseTransaction(database, tenantId, async (transaction) => {
    const [due] = await transaction.$queryRaw<{ id: string; agentId: string }[]>(
      Prisma.sql`SELECT i.id, i.agent_id AS "agentId" ${overdue(tenantId)} AND i.id = ${interactionId}::uuid`,
    );
    if (!due) return false;
    const actor = { tenantId, userId: due.agentId };
    // the same order as an Agent's save, which may be running now
    await transaction.$queryRaw(
      Prisma.sql`SELECT id FROM users WHERE tenant_id = ${tenantId}::uuid AND id = ${due.agentId}::uuid FOR NO KEY UPDATE`,
    );
    await transaction.$queryRaw(
      Prisma.sql`SELECT id FROM interactions WHERE tenant_id = ${tenantId}::uuid AND id = ${due.id}::uuid FOR UPDATE`,
    );
    const interaction = await authorize(transaction, actor, due.id);
    if (interaction.state !== 'WRAPUP') return false;
    const { defaultDispositionId } = await dispositionChoices(
      transaction,
      tenantId,
      interaction.queueId,
    );
    const chosen = await resolveDisposition(transaction, tenantId, interaction.queueId, {
      disposition: null,
      dispositionId: defaultDispositionId,
    });
    await commitWrapup(
      transaction,
      actor,
      interaction,
      { chosen, note: '', commandId: randomUUID(), autoClosed: true, absent: true },
      options,
    );
    return true;
  });
}

/** One round over every tenant; a tenant or a call that fails does not hold up the others. */
export async function closeOverdueWrapups(
  database: PrismaClient,
  options: WrapupOptions = {},
  log: (entry: Record<string, unknown>) => void = (entry) => console.error(JSON.stringify(entry)),
): Promise<void> {
  const tenants = await database.tenant.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
  for (const { id } of tenants) {
    const failed = (error: unknown, interactionId?: string) =>
      log({
        event: 'wrapup.auto_close_failed',
        tenantId: id,
        ...(interactionId ? { interactionId } : {}),
        ...describeBackgroundError(error),
      });
    const calls = await overdueWrapups(database, id).catch((error: unknown) => {
      failed(error);
      return [];
    });
    for (const interactionId of calls)
      await closeOverdueWrapup(database, id, interactionId, options).catch((error: unknown) =>
        failed(error, interactionId),
      );
  }
}

/**
 * #AM3: turns the body into the outcome kind and, unless the body is the legacy one, the tenant
 * disposition it stands for. A disposition must be enabled and offered by the set the work's queue uses.
 */
async function resolveDisposition(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  queueId: string | null,
  input: Pick<ReturnType<typeof inputFrom>, 'disposition' | 'dispositionId'>,
) {
  // the legacy body writes nothing new for a tenant that has never had its dispositions seeded
  const choices = await dispositionChoices(transaction, tenantId, queueId, !input.disposition);
  if (input.disposition) {
    // a client from before AM3 names the kind; it is recorded as the offered disposition of the same
    // code when there is one, so reports by disposition do not split one outcome in two
    const same = choices.dispositions.find(
      (item) => item.code === input.disposition && item.outcomeKind === input.disposition,
    );
    return { kind: input.disposition, snapshot: same ?? null };
  }
  const wanted = input.dispositionId ?? (choices.required ? null : choices.defaultDispositionId);
  if (!wanted) throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'dispositionId' });
  const snapshot = choices.dispositions.find((item) => item.id === wanted);
  if (!snapshot)
    throw new UnprocessableEntityException({
      code: 'DISPOSITION_NOT_OFFERED',
      field: 'dispositionId',
    });
  return { kind: snapshot.outcomeKind, snapshot };
}

export async function readAgentWrapup(database: PrismaClient, actor: Actor, resourceId: string) {
  const interactionId = uuid(resourceId, 'interactionId');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (transaction) => {
    const interaction = await authorize(transaction, actor, interactionId);
    if (interaction.state !== 'COMPLETED')
      throw new ConflictException({ code: 'RESULT_NOT_COMMITTED' });
    const found = (await readTransferMarks(transaction, actor.tenantId, [interactionId]))(
      interactionId,
    );
    // work that was never transferred reads the same as what saving it returned
    const marks = found.transferredFrom || found.transferredTo ? found : {};
    if (interaction.voiceWrapupPolicy === 'VOICE_NOTE_V1')
      return {
        ...(await committedResult(transaction, actor, interactionId)),
        ...marks,
      };
    const completion = await transaction.interactionEvent.findFirst({
      where: { tenantId: actor.tenantId, interactionId, type: 'interaction.wrapup_completed' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { createdAt: true },
    });
    return {
      ...marks,
      interactionId,
      policyVersion: null,
      state: 'COMPLETED',
      disposition: interaction.wrapUpCode,
      note: null,
      recordedAt: (
        completion?.createdAt ??
        interaction.endedAt ??
        interaction.queuedAt
      ).toISOString(),
      recordedAtSource: completion ? 'LEGACY_EVENT' : 'LEGACY_FALLBACK',
      legacy: true,
    };
  });
}

export async function readAgentWrapupCommand(
  database: PrismaClient,
  actor: Actor,
  resourceId: string,
  commandValue: string,
) {
  const interactionId = uuid(resourceId, 'interactionId');
  const commandId = uuid(commandValue, 'commandId');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (transaction) => {
    await authorize(transaction, actor, interactionId);
    const receipt = await transaction.commandReceipt.findUnique({
      where: { tenantId_commandId: { tenantId: actor.tenantId, commandId } },
    });
    if (!receipt) throw new NotFoundException({ code: 'COMMAND_NOT_FOUND' });
    if (
      receipt.actorUserId !== actor.userId ||
      receipt.action !== action ||
      receipt.resourceId !== interactionId
    ) {
      throw new ConflictException({ code: 'COMMAND_ID_REUSED' });
    }
    return { status: 'COMMITTED', result: receipt.result };
  });
}
