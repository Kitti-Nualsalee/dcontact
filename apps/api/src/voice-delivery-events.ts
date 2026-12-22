/**
 * Owner: Integrations — what the API does with a telephony event of a voice delivery: the click-to-call interaction
 * first, then the outcome of the delivery (#1359)
 */
import { ReservationBindingError } from '@d-contact/cxa-contracts';
import type { VoiceTelephonyEvent, VoiceTelephonyOutcomeHandler } from '@d-contact/delivery';
import type { ClickToCallLifecycle } from './click-to-call-lifecycle.js';

export function voiceDeliveryEventHandler(options: {
  lifecycle: Pick<ClickToCallLifecycle, 'handle'>;
  outcomes: Pick<VoiceTelephonyOutcomeHandler, 'handle'>;
  log?(message: string, detail: Record<string, string | undefined>): void;
}) {
  const log = options.log ?? ((message, detail) => console.error(message, detail));
  return async (event: Parameters<ClickToCallLifecycle['handle']>[0] & VoiceTelephonyEvent) => {
    await options.lifecycle.handle(event);
    try {
      await options.outcomes.handle(event);
    } catch (error) {
      // the reservation's state refuses this outcome, and a retry reads the same state: retried for ever it would
      // hold back every later event of the partition. Anything else, such as a database failure, is retried
      if (!(error instanceof ReservationBindingError)) throw error;
      // identifiers only: no number of the customer
      log('[api] voice delivery outcome refused', {
        code: error.code,
        tenantId: event.tenantId,
        deliveryId: event.payload.deliveryId,
        eventId: event.eventId,
        type: event.type,
      });
    }
  };
}
