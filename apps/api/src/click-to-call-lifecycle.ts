/**
 * Owner: Integrations — the lifecycle of a click-to-call interaction (#1359)
 *
 * The Router leaves calls that carry a `deliveryId` to their owner, and this is that owner. The states are the ones
 * of an agent-dialled callback: ASSIGNED while dialling, ACTIVE once the customer answered (the bridge), WRAPUP when
 * an answered call ends, ABANDONED (no wrap-up) when the call ends before that.
 *
 * Telephony events arrive at least once and can be lost (FreeSWITCH does not replay them), so every step is guarded
 * by the state it starts from, and `sweep()` closes whatever no event will ever close.
 */
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { recordVoiceHandlingAttribution } from '@d-contact/router';
import type { TelephonyCallEvent } from '@d-contact/shared';
import { CLICK_TO_CALL_SOURCE } from './click-to-call.js';

/** longer than the two legs can ring (the Agent's own D-Phone, then the customer), so a live dial is never cut */
export const CLICK_TO_CALL_DIAL_TIMEOUT_MS = 3 * 60_000;
/** a call this old has lost its hangup event */
export const CLICK_TO_CALL_MAX_CALL_MS = 8 * 60 * 60_000;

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

type Step =
  | { type: 'answered'; at: Date }
  | { type: 'ended'; reason: string }
  /** the customer answered but the bridge event was lost: wrap-up, not ABANDONED */
  | { type: 'ended_answered'; answeredAt: Date; reason: string };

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
      /** ends a leg that may still be up; unset = only the records are closed */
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
    payload: Pick<TelephonyCallEvent, 'callUuid' | 'deliveryId'>;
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
    await this.apply(
      event.tenantId,
      originate.interactionId,
      event.type === 'call.answered'
        ? { type: 'answered', at: this.now() }
        : { type: 'ended', reason: 'CALL_ENDED' },
    );
  }

  /** the Agent hangs up from Softphone control: works while dialling, and when the hangup event was lost */
  async hangUp(input: {
    tenantId: string;
    interactionId: string;
    agentId: string;
  }): Promise<'ENDED' | 'NOT_ACTIVE' | 'NOT_CLICK_TO_CALL'> {
    const found = await withTenantDatabaseTransaction(this.database, input.tenantId, async (tx) => {
      const interaction = await tx.interaction.findFirst({
        where: { tenantId: input.tenantId, id: input.interactionId, agentId: input.agentId },
        select: { metadata: true },
      });
      if (!interaction || !isClickToCall(interaction.metadata)) return null;
      return tx.dlVoiceOriginate.findFirst({
        where: { tenantId: input.tenantId, interactionId: input.interactionId },
      });
    });
    if (!found) return 'NOT_CLICK_TO_CALL';
    const ended = await this.apply(input.tenantId, input.interactionId, {
      type: 'ended',
      reason: 'AGENT_HANGUP',
    });
    if (!ended) return 'NOT_ACTIVE';
    await this.cancelLeg(found);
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

  async sweepTenant(tenantId: string): Promise<number> {
    const open = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      const interactions = await tx.interaction.findMany({
        where: {
          tenantId,
          channel: 'VOICE',
          direction: 'OUTBOUND',
          state: { in: ['ASSIGNED', 'ACTIVE'] },
          metadata: { path: ['source'], equals: CLICK_TO_CALL_SOURCE },
        },
        select: { id: true, state: true, assignedAt: true, answeredAt: true },
      });
      if (!interactions.length) return [];
      const originates = await tx.dlVoiceOriginate.findMany({
        where: { tenantId, interactionId: { in: interactions.map((row) => row.id) } },
      });
      return interactions.map((interaction) => ({
        interaction,
        originate: originates.find((row) => row.interactionId === interaction.id),
      }));
    });
    const now = this.now().getTime();
    let closed = 0;
    for (const { interaction, originate } of open) {
      // set by the insert; a row without it is as old as can be
      const dialled = interaction.assignedAt?.getTime() ?? 0;
      const answered = originate?.state === 'SETTLED' && originate.outcome === 'DELIVERED';
      let step: Step | undefined;
      let cancel = false;
      if (interaction.state === 'ACTIVE') {
        if (now - (interaction.answeredAt?.getTime() ?? dialled) >= CLICK_TO_CALL_MAX_CALL_MS) {
          step = { type: 'ended', reason: 'CALL_EVENT_LOST' };
          cancel = true;
        }
      } else if (originate?.state === 'SETTLED' && !answered) {
        // cancelled or refused before it was sent, or it failed: no leg is left to wait for
        step = { type: 'ended', reason: 'NOT_CONNECTED' };
      } else if (now - dialled >= CLICK_TO_CALL_DIAL_TIMEOUT_MS) {
        if (answered) {
          step = {
            type: 'ended_answered',
            answeredAt: originate.updatedAt,
            reason: 'CALL_EVENT_LOST',
          };
        } else {
          step = { type: 'ended', reason: 'DIAL_TIMEOUT' };
          cancel = true;
        }
      }
      if (!step || !(await this.apply(tenantId, interaction.id, step))) continue;
      closed += 1;
      if (cancel && originate) await this.cancelLeg(originate);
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
        select: { state: true, metadata: true, assignedAt: true },
      });
      if (!interaction || !isClickToCall(interaction.metadata)) return false;
      const now = this.now();
      const event = (type: string, payload: Prisma.InputJsonObject) =>
        tx.interactionEvent.create({ data: { tenantId, interactionId, type, payload } });
      const agentState = (state: 'BUSY' | 'ACW' | 'AVAILABLE') =>
        tx.agentStateLog.create({
          data: { tenantId, userId: agentId, state, reason: interactionId },
        });

      if (step.type === 'answered') {
        if (interaction.state !== 'ASSIGNED') return false;
        await tx.interaction.update({
          where: { id: interactionId },
          data: { state: 'ACTIVE', answeredAt: step.at },
        });
        await recordVoiceHandlingAttribution(tx, {
          tenantId,
          interactionId,
          agentId,
          sourceEventId: `originate:${interactionId}`,
        });
        await agentState('BUSY');
        await event('interaction.answered', { agentId });
        return true;
      }

      const answered = step.type === 'ended_answered' || interaction.state === 'ACTIVE';
      if (interaction.state !== 'ASSIGNED' && interaction.state !== 'ACTIVE') return false;
      if (answered) {
        await tx.interaction.update({
          where: { id: interactionId },
          data: {
            state: 'WRAPUP',
            endedAt: now,
            ...(step.type === 'ended_answered' ? { answeredAt: step.answeredAt } : {}),
          },
        });
        await keepNotReady(tx, tenantId, agentId, interaction.assignedAt ?? now);
        await agentState('ACW');
        await event('interaction.ended', { agentId, reason: step.reason });
        return true;
      }
      await tx.interaction.update({
        where: { id: interactionId },
        data: { state: 'ABANDONED', endedAt: now },
      });
      await event('interaction.abandoned', { reason: step.reason });
      // only the reservation this call made is given back: a state chosen or set meanwhile stays
      const latest = await tx.agentStateLog.findFirst({
        where: { tenantId, userId: agentId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        select: { state: true, reason: true },
      });
      if (latest?.state !== 'RESERVED' || latest.reason !== interactionId) return true;
      const busy = await tx.interaction.findFirst({
        where: { tenantId, agentId, state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] } },
        select: { id: true },
      });
      if (!busy) await agentState('AVAILABLE');
      return true;
    });
  }

  /** best effort: the records are already closed, and a leg that is gone ignores the command */
  private async cancelLeg(originate: {
    tenantId: string;
    telephonyNodeId: string;
    originationUuid: string;
    deliveryId: string;
  }): Promise<void> {
    if (!this.options.publisher) return;
    const outbox = await withTenantDatabaseTransaction(this.database, originate.tenantId, (tx) =>
      tx.dlOutboxEntry.findFirst({
        where: { tenantId: originate.tenantId, deliveryId: originate.deliveryId },
        select: { providerRequestKey: true },
      }),
    );
    if (!outbox) return;
    try {
      await this.options.publisher.publish({
        tenantId: originate.tenantId,
        command: {
          type: 'call.cancel',
          vendor: 'freeswitch',
          telephonyNodeId: originate.telephonyNodeId,
          callUuid: originate.originationUuid,
          deliveryId: originate.deliveryId,
          providerRequestKey: outbox.providerRequestKey,
        },
      });
    } catch {
      console.error('[api] click-to-call leg cancel publish failed');
    }
  }
}

/**
 * Click-to-call does not require Ready. An Agent who was Not Ready or Offline when dialling stays Not Ready after the
 * wrap-up, unless they chose an after-work state themselves.
 */
async function keepNotReady(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
  dialledAt: Date,
): Promise<void> {
  const before = await tx.agentStateLog.findFirst({
    where: { tenantId, userId, startedAt: { lt: dialledAt } },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    select: { state: true, reasonCode: true },
  });
  if (before?.state !== 'BREAK' && before?.state !== 'OFFLINE') return;
  await tx.agentAfterWorkState.upsert({
    where: { tenantId_userId: { tenantId, userId } },
    create: { tenantId, userId, state: 'BREAK', reasonCode: before.reasonCode },
    update: {},
  });
}
