/**
 * Owner: Integrations — the lifecycle of a click-to-call interaction (#1359)
 *
 * The Router leaves calls that carry a `deliveryId` to their owner, and this is that owner. The states are the ones
 * of an agent-dialled callback: ASSIGNED while dialling, ACTIVE once the customer answered (the bridge), WRAPUP when
 * an answered call ends, ABANDONED (no wrap-up) when the call ends before that.
 *
 * Only Telephony knows whether a leg is still up, so nothing here ends a call because time passed. Telephony events
 * arrive at least once and can be lost, and Telephony repeats what the line shows until the records agree
 * (`ClickToCallReconciler`, marked `recovered`), so every step is guarded by the state it starts from.
 */
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { recordVoiceHandlingAttribution } from '@d-contact/router';
import type { TelephonyCallEvent } from '@d-contact/shared';
import { CLICK_TO_CALL_SOURCE } from './click-to-call.js';

export interface ClickToCallCancelCommandPublisher {
  publish(input: {
    tenantId: string;
    command: {
      type: 'call.cancel';
      vendor: 'freeswitch';
      telephonyNodeId: string;
      callUuid: string;
      deliveryId: string;
      providerRequestKey: string;
    };
  }): Promise<void>;
}

/** why a dialled call never reached the customer, as far as the line can tell */
export const DIAL_OUTCOMES = ['NO_ANSWER', 'BUSY', 'UNREACHABLE', 'CANCELLED'] as const;
export type DialOutcome = (typeof DIAL_OUTCOMES)[number];

const OUTCOME_OF_CAUSE: Record<string, DialOutcome> = {
  NO_ANSWER: 'NO_ANSWER',
  NO_USER_RESPONSE: 'NO_ANSWER',
  ALLOTTED_TIMEOUT: 'NO_ANSWER',
  USER_BUSY: 'BUSY',
  UNALLOCATED_NUMBER: 'UNREACHABLE',
  INVALID_NUMBER_FORMAT: 'UNREACHABLE',
  NUMBER_CHANGED: 'UNREACHABLE',
  SUBSCRIBER_ABSENT: 'UNREACHABLE',
  USER_NOT_REGISTERED: 'UNREACHABLE',
  ORIGINATOR_CANCEL: 'CANCELLED',
};

/** a cause that may be the route or the carrier (rejected, no route, congestion) says nothing about the customer */
export function dialOutcomeOf(bridgeCause: string | undefined): DialOutcome | undefined {
  return bridgeCause && Object.hasOwn(OUTCOME_OF_CAUSE, bridgeCause)
    ? OUTCOME_OF_CAUSE[bridgeCause]
    : undefined;
}

/**
 * How a click-to-call of this Agent that never connected ended. `outcome` null = the line did not say why;
 * the answer itself is null when the Agent has no such call
 */
export async function readDialOutcome(
  database: PrismaClient,
  actor: { tenantId: string; userId: string },
  interactionId: string,
): Promise<{ outcome: DialOutcome | null } | null> {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const interaction = await tx.interaction.findFirst({
      where: {
        tenantId: actor.tenantId,
        id: interactionId,
        agentId: actor.userId,
        state: 'ABANDONED',
      },
      select: {
        metadata: true,
        events: {
          where: { type: 'interaction.abandoned' },
          orderBy: { id: 'desc' },
          take: 1,
          select: { payload: true },
        },
      },
    });
    if (!interaction || !isClickToCall(interaction.metadata)) return null;
    const outcome = (interaction.events[0]?.payload as { outcome?: unknown } | undefined)?.outcome;
    return { outcome: DIAL_OUTCOMES.find((known) => known === outcome) ?? null };
  });
}

type Step =
  | { type: 'answered'; at: Date }
  /** `recovered`: the line was found gone later, so `at` is not when the call ended */
  | { type: 'ended'; at: Date; reason: string; recovered?: boolean; outcome?: DialOutcome };

/** whether the metadata of an interaction says click-to-call dialled it */
export function isClickToCall(metadata: unknown): boolean {
  return (
    Boolean(metadata) &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).source === CLICK_TO_CALL_SOURCE
  );
}

export class ClickToCallLifecycle {
  private readonly now: () => Date;

  constructor(
    private readonly database: PrismaClient,
    private readonly options: {
      /** asks Telephony to end a leg; without it the Agent cannot hang up from here */
      publisher?: ClickToCallCancelCommandPublisher;
      now?: () => Date;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** a telephony event of the Agent leg, whose UUID is the origination UUID; anything else is ignored */
  async handle(event: {
    type: string;
    tenantId: string;
    occurredAt: string;
    payload: Pick<TelephonyCallEvent, 'callUuid' | 'deliveryId' | 'recovered' | 'bridgeCause'>;
  }): Promise<void> {
    if (event.type !== 'call.answered' && event.type !== 'call.hangup') return;
    const { deliveryId, callUuid } = event.payload;
    if (!deliveryId) return;
    const originate = await withTenantDatabaseTransaction(this.database, event.tenantId, (tx) =>
      tx.dlVoiceOriginate.findFirst({
        where: { tenantId: event.tenantId, deliveryId, originationUuid: callUuid },
        select: { interactionId: true },
      }),
    );
    if (!originate) return;
    const occurred = new Date(event.occurredAt);
    const at = Number.isNaN(occurred.getTime()) ? this.now() : occurred;
    await this.apply(
      event.tenantId,
      originate.interactionId,
      event.type === 'call.answered'
        ? { type: 'answered', at }
        : {
            type: 'ended',
            at,
            reason: event.payload.recovered ? 'CALL_EVENT_LOST' : 'CALL_ENDED',
            recovered: event.payload.recovered === true,
            outcome: dialOutcomeOf(event.payload.bridgeCause),
          },
    );
  }

  /**
   * The Agent hangs up from Softphone control. This only asks: the records follow the hangup of the leg, so a call that
   * is still up is never shown as ended. A request that cannot be sent fails, and asking again is harmless
   */
  async hangUp(input: {
    tenantId: string;
    interactionId: string;
    agentId: string;
  }): Promise<'ENDED' | 'NOT_ACTIVE' | 'NOT_CLICK_TO_CALL'> {
    const found = await withTenantDatabaseTransaction(this.database, input.tenantId, async (tx) => {
      const interaction = await tx.interaction.findFirst({
        where: { tenantId: input.tenantId, id: input.interactionId, agentId: input.agentId },
        select: { state: true, metadata: true, externalId: true },
      });
      if (!interaction || !isClickToCall(interaction.metadata) || !interaction.externalId)
        return null;
      const originate = await tx.dlVoiceOriginate.findFirst({
        where: { tenantId: input.tenantId, originationUuid: interaction.externalId },
      });
      if (!originate) return null;
      const outbox = await tx.dlOutboxEntry.findFirst({
        where: { tenantId: input.tenantId, deliveryId: originate.deliveryId },
        select: { providerRequestKey: true },
      });
      return { state: interaction.state, originate, outbox };
    });
    if (!found) return 'NOT_CLICK_TO_CALL';
    if (found.state !== 'ASSIGNED' && found.state !== 'ACTIVE') return 'NOT_ACTIVE';
    if (!this.options.publisher || !found.outbox)
      throw new Error('CLICK_TO_CALL_CANCEL_UNAVAILABLE');
    await this.options.publisher.publish({
      tenantId: input.tenantId,
      command: {
        type: 'call.cancel',
        vendor: 'freeswitch',
        telephonyNodeId: found.originate.telephonyNodeId,
        callUuid: found.originate.originationUuid,
        deliveryId: found.originate.deliveryId,
        providerRequestKey: found.outbox.providerRequestKey,
      },
    });
    return 'ENDED';
  }

  /** every tenant; safe to run on several instances at once */
  async sweep(): Promise<number> {
    const tenants = await this.database.tenant.findMany({ select: { id: true } });
    let closed = 0;
    let failed: unknown;
    for (const tenant of tenants) {
      try {
        closed += await this.sweepTenant(tenant.id);
      } catch (error) {
        // one tenant must not keep the others waiting; the loop logs it
        failed = error;
      }
    }
    if (failed) throw failed;
    return closed;
  }

  /** closes dials that the records alone show never connected: cancelled or refused before sending, or failed */
  async sweepTenant(tenantId: string): Promise<number> {
    const over = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      // the constants match the partial index interactions_open_dialled_idx
      const open = await tx.$queryRaw<{ external_id: string }[]>`
        SELECT external_id FROM interactions
        WHERE tenant_id = ${tenantId}::uuid AND channel = 'VOICE' AND direction = 'OUTBOUND'
          AND state = 'ASSIGNED' AND external_id IS NOT NULL
          AND metadata->>'source' = 'DPHONE_CLICK_TO_CALL'`;
      if (!open.length) return [];
      return tx.dlVoiceOriginate.findMany({
        where: {
          tenantId,
          originationUuid: { in: open.map((row) => row.external_id) },
          state: 'SETTLED',
          OR: [{ outcome: null }, { outcome: { not: 'DELIVERED' } }],
        },
        select: { interactionId: true },
      });
    });
    let closed = 0;
    for (const { interactionId } of over) {
      const step: Step = { type: 'ended', at: this.now(), reason: 'NOT_CONNECTED' };
      if (await this.apply(tenantId, interactionId, step)) closed += 1;
    }
    return closed;
  }

  /** false = the interaction is not in a state this step starts from */
  private apply(tenantId: string, interactionId: string, step: Step): Promise<boolean> {
    return withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      // the lock of the managed runtime: its offers to this Agent never interleave with this change
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('dc:v1:managed-runtime:'||${tenantId},0))`;
      const work = await tx.interaction.findFirst({
        where: { tenantId, id: interactionId },
        select: { agentId: true },
      });
      if (!work?.agentId) return false;
      const agentId = work.agentId;
      await tx.$queryRaw`SELECT id FROM users WHERE tenant_id=${tenantId}::uuid AND id=${agentId}::uuid FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT id FROM interactions WHERE tenant_id=${tenantId}::uuid AND id=${interactionId}::uuid FOR UPDATE`;
      const interaction = await tx.interaction.findFirst({
        where: { tenantId, id: interactionId, agentId },
        select: {
          state: true,
          metadata: true,
          assignedAt: true,
          answeredAt: true,
          externalId: true,
        },
      });
      if (!interaction || !isClickToCall(interaction.metadata)) return false;
      const event = (type: string, payload: Prisma.InputJsonObject) =>
        tx.interactionEvent.create({ data: { tenantId, interactionId, type, payload } });
      const latestState = () =>
        tx.agentStateLog.findFirst({
          where: { tenantId, userId: agentId },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          select: { state: true, reason: true, reasonCode: true },
        });
      const agentState = (state: 'BUSY' | 'ACW' | 'AVAILABLE') =>
        tx.agentStateLog.create({
          data: { tenantId, userId: agentId, state, reason: interactionId },
        });
      const attribute = () =>
        recordVoiceHandlingAttribution(tx, {
          tenantId,
          interactionId,
          agentId,
          sourceEventId: `originate:${interactionId}`,
        });

      if (step.type === 'answered') {
        if (interaction.state !== 'ASSIGNED') return false;
        await tx.interaction.update({
          where: { id: interactionId },
          data: { state: 'ACTIVE', answeredAt: step.at },
        });
        await attribute();
        await agentState('BUSY');
        await event('interaction.answered', { agentId });
        return true;
      }

      if (interaction.state !== 'ASSIGNED' && interaction.state !== 'ACTIVE') return false;
      // the customer answered but the bridge event was lost: the delivery still knows
      let answeredAt = interaction.answeredAt;
      let bridgeLost = false;
      if (interaction.state === 'ASSIGNED' && interaction.externalId) {
        const delivered = await tx.dlVoiceOriginate.findFirst({
          where: {
            tenantId,
            originationUuid: interaction.externalId,
            state: 'SETTLED',
            outcome: 'DELIVERED',
          },
          select: { updatedAt: true },
        });
        if (delivered) {
          answeredAt = delivered.updatedAt;
          bridgeLost = true;
        }
      }
      if (interaction.state === 'ACTIVE' || bridgeLost) {
        answeredAt ??= step.at;
        // an end nobody saw has no talk time to claim
        const endedAt = step.recovered || step.at < answeredAt ? answeredAt : step.at;
        await tx.interaction.update({
          where: { id: interactionId },
          data: { state: 'WRAPUP', answeredAt, endedAt },
        });
        if (bridgeLost) await attribute();
        const offline = (await latestState())?.state === 'OFFLINE';
        await keepNotReady(tx, tenantId, agentId, interaction.assignedAt ?? step.at, offline);
        if (!offline) await agentState('ACW');
        await event('interaction.ended', { agentId, reason: step.reason });
        return true;
      }
      await tx.interaction.update({
        where: { id: interactionId },
        data: { state: 'ABANDONED', endedAt: step.at },
      });
      await event('interaction.abandoned', {
        reason: step.reason,
        ...(step.outcome ? { outcome: step.outcome } : {}),
      });
      // only the reservation this call made is given back: a state chosen or set meanwhile stays
      const latest = await latestState();
      if (latest?.state !== 'RESERVED' || latest.reason !== interactionId) return true;
      const busy = await tx.interaction.findFirst({
        where: { tenantId, agentId, state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] } },
        select: { id: true },
      });
      if (!busy) await agentState('AVAILABLE');
      return true;
    });
  }
}

/**
 * Click-to-call does not require Ready. An Agent who was Not Ready or Offline when dialling, or is Offline when the
 * call is closed, stays Not Ready after the wrap-up, unless they chose an after-work state themselves.
 */
async function keepNotReady(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
  dialledAt: Date,
  offline: boolean,
): Promise<void> {
  const before = await tx.agentStateLog.findFirst({
    where: { tenantId, userId, startedAt: { lt: dialledAt } },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    select: { state: true, reasonCode: true },
  });
  const wasAway = before?.state === 'BREAK' || before?.state === 'OFFLINE';
  if (!wasAway && !offline) return;
  const reasonCode = wasAway ? before.reasonCode : null;
  await tx.agentAfterWorkState.upsert({
    where: { tenantId_userId: { tenantId, userId } },
    create: { tenantId, userId, state: 'BREAK', reasonCode },
    update: {},
  });
}
