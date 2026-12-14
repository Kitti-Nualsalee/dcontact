import { recordPostWrapupState } from './agent-not-ready.js';
import { createHash } from 'node:crypto';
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
import { recordDispositionOutcome } from './interaction-outcome-outbox.js';
import { dispositionChoices } from './dispositions.js';

type Actor = { tenantId: string; userId: string };
const action = 'AGENT_WRAPUP_V1_SUBMIT';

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
      (key) => !['disposition', 'dispositionId', 'note', 'commandId'].includes(key),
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
  if ([...note].length < 1 || [...note].length > 2000) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'note' });
  }
  return {
    disposition: (input.disposition ?? null) as 'CUSTOMER_ASSISTED' | 'FOLLOW_UP_REQUIRED' | null,
    dispositionId,
    note,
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
    recordedAt: result.recordedAt.toISOString(),
    recordedAtSource: 'SERVER_COMMIT' as const,
    legacy: false as const,
  };
}

export async function saveAgentWrapup(
  database: PrismaClient,
  actor: Actor,
  resourceId: string,
  body: unknown,
  /** #1067: write the `interaction.outcome_recorded` outbox row with the result (deployment flag) */
  options: {
    emitOutcome?: boolean;
    /**
     * #AM3: the event also names the tenant disposition (`DISPOSITIONS=on`). Off, it carries the kind
     * only, so an outcome consumer built before AM3 never sees the new field.
     */
    dispositionCodes?: boolean;
  } = {},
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
    await transaction.interactionWrapupResult.create({
      data: {
        tenantId: actor.tenantId,
        ownerAgentId: actor.userId,
        interactionId,
        policyVersion: 1,
        disposition: chosen.kind,
        note: input.note,
        commandId: input.commandId,
        ...(chosen.snapshot
          ? {
              dispositionId: chosen.snapshot.id,
              dispositionCode: chosen.snapshot.code,
              dispositionNameTh: chosen.snapshot.name.th,
              dispositionNameEn: chosen.snapshot.name.en,
            }
          : {}),
      },
    });
    await transaction.interaction.update({
      where: { id: interactionId },
      data: { state: 'COMPLETED', wrapUpCode: chosen.kind },
    });
    await transaction.interactionEvent.create({
      data: {
        tenantId: actor.tenantId,
        interactionId,
        type: 'interaction.wrapup_completed',
        payload: {
          disposition: chosen.kind,
          ...(chosen.snapshot ? { dispositionCode: chosen.snapshot.code } : {}),
          commandId: input.commandId,
        },
      },
    });
    // #1044 an Agent may still hold other chats: the state follows what is left in hand, and the
    // after-work state applies once the last chat is done
    if (interaction.channel === 'WEBCHAT' || interaction.channel === 'LINE')
      await syncAgentWebchatState(transaction, actor.tenantId, actor.userId, {
        workCompleted: true,
      });
    else await recordPostWrapupState(transaction, actor.tenantId, actor.userId);
    const result = await committedResult(transaction, actor, interactionId);
    if (options.emitOutcome)
      await recordDispositionOutcome(transaction, {
        tenantId: actor.tenantId,
        interactionId,
        contactId: interaction.contactId,
        disposition: chosen.kind,
        ...(chosen.snapshot && options.dispositionCodes
          ? { dispositionCode: chosen.snapshot.code }
          : {}),
        commandId: input.commandId,
        recordedAt: new Date(result.recordedAt),
      });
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

/**
 * #AM3: turns the body into the outcome kind and, unless the body is the legacy one, the tenant
 * disposition it stands for. A disposition must be enabled and offered by the set the work's queue uses.
 */
async function resolveDisposition(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  queueId: string | null,
  input: ReturnType<typeof inputFrom>,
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
    if (interaction.voiceWrapupPolicy === 'VOICE_NOTE_V1')
      return committedResult(transaction, actor, interactionId);
    const completion = await transaction.interactionEvent.findFirst({
      where: { tenantId: actor.tenantId, interactionId, type: 'interaction.wrapup_completed' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { createdAt: true },
    });
    return {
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
