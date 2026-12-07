import { quarantineConsumedEvent, type ConsumedEvent, type DlqPublisher } from '@d-contact/kafka';
import type { TelephonyCallEvent } from '@d-contact/shared';
import { UnprocessableVoiceEventError, type InboundVoiceRouter } from './inbound-voice-router.js';

const HANDLED_TYPES = new Set(['call.created', 'call.answered', 'call.hangup', 'call.input']);

/**
 * Routes telephony events and sends the ones that can never succeed to the DLQ so the offset commits.
 * Any other failure (e.g. the database is down) still propagates, so Kafka retries it.
 */
export function createInboundVoiceHandler(
  router: Pick<InboundVoiceRouter, 'handle'>,
  dlq: DlqPublisher,
  warn: (message: string) => void = console.warn,
) {
  return async (consumed: ConsumedEvent<TelephonyCallEvent>): Promise<void> => {
    if (!HANDLED_TYPES.has(consumed.event.type)) return;
    // an outbound delivery call is not an inbound call; its owner follows it by deliveryId
    if (consumed.event.payload.deliveryId) return;
    try {
      await router.handle(consumed.event);
    } catch (error) {
      if (!(error instanceof UnprocessableVoiceEventError)) throw error;
      await quarantineConsumedEvent(dlq, consumed, error.message);
      warn(
        `router quarantined ${consumed.event.type} at ${consumed.topic}/${consumed.partition}/${consumed.offset}: ${error.message}`,
      );
    }
  };
}
