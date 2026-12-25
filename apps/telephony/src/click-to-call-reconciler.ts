/**
 * Owner: Telephony — keeps the records of click-to-call in step with the line (#1359)
 *
 * The API follows these calls by their telephony events, and an event published while it is away is lost. Every round
 * this reads the open calls of this node, looks at the Agent leg in FreeSWITCH and says again what the records missed:
 * `call.answered` for a leg bridged to an answered customer, `call.hangup` for a leg that is gone. It only reports what
 * it can see; a line that cannot be read is left for the next round.
 */
import { randomUUID } from 'node:crypto';
import { type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { KafkaEventEnvelope } from '@d-contact/kafka';
import type { TelephonyCallEvent } from '@d-contact/shared';

/**
 * Longer than both legs can ring (the Agent's own D-Phone, then the customer): until then a leg that does not exist
 * may be one FreeSWITCH has not made yet. After it, no originate still waiting is run (`ORIGINATE_TTL_MS`)
 */
export const CLICK_TO_CALL_LEG_WAIT_MS = 3 * 60_000;
/** one miss can be the moment between the end of a leg and the delivery of its own hangup event */
const MISSES_TO_END = 2;

export interface ClickToCallReconcilerOptions {
  database: PrismaClient;
  nodeId: string;
  esl: { request(command: string): Promise<string> };
  publish(event: KafkaEventEnvelope<TelephonyCallEvent>): Promise<unknown>;
  /** an originate this process cancelled, refused to run or saw fail: no leg will ever come */
  isDropped?(originationUuid: string): boolean;
  /** an originate this process knows it never handed to FreeSWITCH */
  isNeverRun?(originationUuid: string): boolean;
  now?: () => Date;
  log?(message: string, error: unknown): void;
}

interface OpenCall {
  state: string;
  dialledAt: number;
  originationUuid: string;
  deliveryId: string;
  providerRequestKey: string;
  /** the provider took the originate, so the leg did exist */
  accepted: boolean;
}

/** the leg of a click-to-call originate, from the argument FreeSWITCH echoes in the result of the job */
export function failedOriginationUuid(argument: unknown): string | undefined {
  if (typeof argument !== 'string') return undefined;
  return /^\{origination_uuid=([0-9a-f-]{36}),dcontact_tenant_id=/i.exec(argument)?.[1];
}

export class ClickToCallReconciler {
  private readonly misses = new Map<string, number>();
  private readonly now: () => Date;

  constructor(private readonly options: ClickToCallReconcilerOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async tick(): Promise<void> {
    const tenants = await this.options.database.tenant.findMany({ select: { id: true } });
    for (const { id } of tenants) {
      try {
        await this.tickTenant(id);
      } catch (error) {
        this.options.log?.('click-to-call reconcile failed', error);
      }
    }
  }

  async tickTenant(tenantId: string): Promise<void> {
    for (const call of await this.openCalls(tenantId)) {
      try {
        await this.check(tenantId, call);
      } catch (error) {
        // unknown is not gone: leave it and look again
        this.misses.delete(call.originationUuid);
        this.options.log?.('click-to-call leg unread', error);
      }
    }
  }

  private openCalls(tenantId: string): Promise<OpenCall[]> {
    return withTenantDatabaseTransaction(this.options.database, tenantId, async (tx) => {
      // the constants match the partial index interactions_open_dialled_idx
      const open = await tx.$queryRaw<
        { state: string; assigned_at: Date | null; external_id: string }[]
      >`
        SELECT state::text AS state, assigned_at, external_id FROM interactions
        WHERE tenant_id = ${tenantId}::uuid AND channel = 'VOICE' AND direction = 'OUTBOUND'
          AND state IN ('ASSIGNED', 'ACTIVE') AND external_id IS NOT NULL
          AND metadata->>'source' = 'DPHONE_CLICK_TO_CALL'`;
      if (!open.length) return [];
      const originates = await tx.dlVoiceOriginate.findMany({
        where: {
          tenantId,
          telephonyNodeId: this.options.nodeId,
          originationUuid: { in: open.map((row) => row.external_id) },
        },
      });
      if (!originates.length) return [];
      const outboxes = await tx.dlOutboxEntry.findMany({
        where: { tenantId, deliveryId: { in: originates.map((row) => row.deliveryId) } },
        select: { deliveryId: true, providerRequestKey: true, state: true, outcome: true },
      });
      return originates.flatMap((originate) => {
        const work = open.find((row) => row.external_id === originate.originationUuid);
        const outbox = outboxes.find((row) => row.deliveryId === originate.deliveryId);
        if (!work || !outbox) return [];
        return {
          state: work.state,
          dialledAt: work.assigned_at?.getTime() ?? 0,
          originationUuid: originate.originationUuid,
          deliveryId: originate.deliveryId,
          providerRequestKey: outbox.providerRequestKey,
          accepted: outbox.state === 'SUBMITTED' || outbox.outcome === 'DELIVERED',
        };
      });
    });
  }

  private async check(tenantId: string, call: OpenCall): Promise<void> {
    const leg = call.originationUuid;
    if (await this.exists(leg)) {
      this.misses.delete(leg);
      if (call.state !== 'ASSIGNED') return;
      const answeredAt = await this.customerAnsweredAt(leg);
      if (answeredAt) await this.report(tenantId, call, 'call.answered', answeredAt);
      return;
    }
    const dropped = this.options.isDropped?.(leg) === true;
    const over =
      dropped ||
      call.state === 'ACTIVE' ||
      call.accepted ||
      this.now().getTime() - call.dialledAt >= CLICK_TO_CALL_LEG_WAIT_MS;
    if (!over) return;
    const misses = (this.misses.get(leg) ?? 0) + 1;
    this.misses.set(leg, misses);
    // said again every round until the records move; a leg known never to come needs no second look, but one that was
    // answered did come: its own hangup event, with the real end, may be on the way
    if ((dropped && call.state === 'ASSIGNED') || misses >= MISSES_TO_END)
      await this.report(tenantId, call, 'call.hangup', this.now());
  }

  private async exists(leg: string): Promise<boolean> {
    const value = (await this.options.esl.request(`api uuid_exists ${leg}`)).trim();
    if (value !== 'true' && value !== 'false') throw new Error('CLICK_TO_CALL_PROBE_UNCONFIRMED');
    return value === 'true';
  }

  /** the time the leg bridged to this one was answered; null = still ringing, or not bridged */
  private async customerAnsweredAt(leg: string): Promise<Date | null> {
    const partner = (await this.options.esl.request(`api uuid_getvar ${leg} bridge_uuid`)).trim();
    if (!/^[0-9a-f-]{36}$/i.test(partner)) return null;
    // microseconds since the epoch, 0 while ringing (a bridge can be made on early media)
    const time = (
      await this.options.esl.request(`api uuid_getvar ${partner} answered_time`)
    ).trim();
    return /^\d+$/.test(time) && Number(time) > 0 ? new Date(Number(time) / 1000) : null;
  }

  private async report(
    tenantId: string,
    call: OpenCall,
    type: 'call.answered' | 'call.hangup',
    at: Date,
  ): Promise<void> {
    await this.options.publish({
      eventId: randomUUID(),
      type,
      tenantId,
      occurredAt: at.toISOString(),
      correlationId: call.originationUuid,
      orderingKey: call.originationUuid,
      payload: {
        callUuid: call.originationUuid,
        vendor: 'freeswitch',
        telephonyNodeId: this.options.nodeId,
        caller: '',
        destination: '',
        deliveryId: call.deliveryId,
        providerRequestKey: call.providerRequestKey,
        recovered: true,
        ...(type === 'call.hangup' && this.options.isNeverRun?.(call.originationUuid)
          ? { originateNotRun: true }
          : {}),
      },
    });
  }
}
