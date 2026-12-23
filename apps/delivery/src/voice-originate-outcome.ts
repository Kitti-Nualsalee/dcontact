/** Durable outcome path of E1.18: Telephony sends only already-normalized facts. */
import type { PrismaClient } from '@d-contact/db';
import {
  actionKey as toActionKey,
  deliveryId as toDeliveryId,
  outcomeRef as toOutcomeRef,
  providerRequestKey as toProviderRequestKey,
  reservationId as toReservationId,
  tenantId as toTenantId,
  type ContactGovernancePort,
} from '@d-contact/cxa-contracts';
import {
  VoiceOriginateRepository,
  type VoiceOriginateDelivery,
} from './voice-originate-repository.js';

export interface VoiceOriginateOutcomeInput {
  tenantId: string;
  deliveryId: string;
  correlationId: string;
  outcomeRef: string;
  occurredAt: string;
  outcome: 'PROVIDER_ACCEPTED' | 'DELIVERED' | 'DELIVERY_FAILED';
  /** #1359: Telephony knows it never ran the originate */
  originateNotRun?: boolean;
}

export type VoiceOriginateOutcomeResult = 'APPLIED' | 'REPLAY' | 'NOT_FOUND' | 'INVALID_STATE';

export class VoiceOriginateOutcomeProcessor {
  private readonly repository: VoiceOriginateRepository;

  constructor(
    database: PrismaClient,
    private readonly governance: ContactGovernancePort,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.repository = new VoiceOriginateRepository(database);
  }

  async record(input: VoiceOriginateOutcomeInput): Promise<VoiceOriginateOutcomeResult> {
    const delivery = await this.repository.findByDeliveryId(input.tenantId, input.deliveryId);
    if (!delivery) return 'NOT_FOUND';
    if (delivery.outbox.state === 'SETTLED') return 'REPLAY';
    if (delivery.outbox.state === 'QUEUED') return 'INVALID_STATE';

    if (input.outcome === 'PROVIDER_ACCEPTED') return this.accept(delivery, input);
    let outcome: 'DELIVERED' | 'DELIVERY_FAILED' | 'PROVIDER_REJECTED' = input.outcome;
    // a delivery the provider never accepted cannot have failed in delivery (#1359)
    if (outcome === 'DELIVERY_FAILED' && delivery.outbox.state !== 'SUBMITTED') {
      if (input.originateNotRun) outcome = 'PROVIDER_REJECTED';
      // whether the call was made is unknown: the reservation is not released on a guess
      else if (delivery.outbox.state === 'SUBMITTING') return 'INVALID_STATE';
    }
    await this.governance.settleDelivery({
      ...this.binding(delivery, input.correlationId),
      providerRequestKey: toProviderRequestKey(delivery.outbox.providerRequestKey),
      outcomeRef: toOutcomeRef(input.outcomeRef),
      outcome,
      // the deployment refused or was too late: not an attempt to reach the customer
      ...(outcome === 'PROVIDER_REJECTED' ? { rejectionScope: 'OPERATIONAL' as const } : {}),
      occurredAt: input.occurredAt,
    });
    await this.repository.settle(delivery, {
      outcome,
      outcomeRef: input.outcomeRef,
      settledAt: this.now(),
    });
    return 'APPLIED';
  }

  private async accept(
    delivery: VoiceOriginateDelivery,
    input: VoiceOriginateOutcomeInput,
  ): Promise<VoiceOriginateOutcomeResult> {
    await this.governance.confirmProviderAcceptance({
      ...this.binding(delivery, input.correlationId),
      providerRequestKey: toProviderRequestKey(delivery.outbox.providerRequestKey),
    });
    const accepted = await this.repository.advanceOutbox(
      delivery.outbox.tenantId,
      delivery.outbox.deliveryId,
      ['SUBMITTING'],
      { state: 'SUBMITTED' },
    );
    return accepted ? 'APPLIED' : 'REPLAY';
  }

  private binding(delivery: VoiceOriginateDelivery, correlationId: string) {
    return {
      tenantId: toTenantId(delivery.outbox.tenantId),
      correlationId,
      reservationId: toReservationId(delivery.outbox.reservationId),
      actionKey: toActionKey(delivery.outbox.actionKey),
      deliveryId: toDeliveryId(delivery.outbox.deliveryId),
    };
  }
}
