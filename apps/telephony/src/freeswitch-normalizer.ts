import type { KafkaEventEnvelope } from '@d-contact/kafka';
import type { TelephonyCallEvent, TelephonyCallEventType } from '@d-contact/shared';

export interface FreeSwitchEvent {
  /** #1112: set on both legs of a Phone call (phone-call-dispatcher.ts) */
  variable_dcontact_phone_call_id?: unknown;
  /** #1365 the caller a voice bot leg was dialled for */
  variable_dcontact_bot_call?: unknown;
  'Event-Name'?: unknown;
  'Job-UUID'?: unknown;
  'Job-Command'?: string;
  'Job-Command-Arg'?: string;
  Body?: unknown;
  'Unique-ID'?: unknown;
  'Caller-Caller-ID-Number'?: unknown;
  'Caller-Privacy-Hide-Number'?: unknown;
  'Caller-Destination-Number'?: unknown;
  'Call-Direction'?: unknown;
  'DTMF-Digit'?: unknown;
  'Speech-Result'?: unknown;
  'Bridge-A-Unique-ID'?: unknown;
  'Bridge-B-Unique-ID'?: unknown;
  variable_domain_name?: unknown;
  variable_dcontact_tenant_id?: unknown;
  variable_dcontact_delivery_id?: unknown;
  variable_dcontact_provider_request_key?: unknown;
  variable_dcontact_call_uuid?: unknown;
  variable_dcontact_node_id?: unknown;
  variable_dcontact_offer_id?: unknown;
  variable_dcontact_agent_id?: unknown;
  variable_dcontact_bleg_uuid?: unknown;
  variable_loopback_leg?: unknown;
  'Hangup-Cause'?: unknown;
  /** set on the leg that ran `bridge`: how dialling the other leg ended (SUCCESS once it answered) */
  variable_originate_disposition?: unknown;
  variable_sip_hangup_disposition?: unknown;
}

export interface FreeSwitchNormalizationDependencies {
  resolveTenantId(sipDomain: string): string | undefined;
  /** DTMF/DETECTED_SPEECH have no channel variables, so they reference the tenant of the existing call */
  resolveTenantIdForCall?(callUuid: string): string | undefined;
  telephonyNodeId: string;
  eventId(): string;
  now(): string;
}

export class FreeSwitchNormalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FreeSwitchNormalizationError';
  }
}

/**
 * The caller's number as the rest of the system may see it. A caller who asks to hide the number (`Privacy: id`, or
 * `privacy=full` of a Remote-Party-ID) still arrives with it: the carrier trusts us with the number, and FreeSWITCH
 * only adds the flag. It stops here, so it is neither stored nor shown. `isDeniedAgentDirectOutbound` reads the raw
 * number on purpose: an Agent must not get around it by asking for privacy
 */
export function callerIdNumber(event: FreeSwitchEvent): string | undefined {
  const caller = event['Caller-Caller-ID-Number'];
  if (typeof caller !== 'string') return undefined;
  return event['Caller-Privacy-Hide-Number'] === 'true' ? 'anonymous' : caller;
}

/**
 * An Agent dialling an outside number from D-Phone, which the dialplan denies. A leg the switch originated for a
 * managed offer (`dcontact_offer_id`) is never one: on a callback or Outbound Preview call the Agent leg shows the
 * customer number as caller ID (a 1xxx test customer looks like an Agent) and a WebRTC D-Phone's destination is
 * its random contact user, so without this its CHANNEL_ANSWER was dropped and the bridge became LATE_ANSWER (#1086)
 */
export function isDeniedAgentDirectOutbound(event: FreeSwitchEvent): boolean {
  const caller = event['Caller-Caller-ID-Number'];
  const destination = event['Caller-Destination-Number'];
  return (
    typeof caller === 'string' &&
    /^1[0-9]{3}$/.test(caller) &&
    typeof destination === 'string' &&
    !/^(?:1[0-9]{3}|200[01]|9196)$/.test(destination) &&
    event.variable_dcontact_delivery_id === undefined &&
    event.variable_dcontact_offer_id === undefined
  );
}

/**
 * A loopback channel pair has an A leg (the leg the bridge sees: the customer leg of the call) and a B leg that runs
 * the dialplan behind it. FreeSWITCH copies every channel variable to the B leg, including `dcontact_*`, so its
 * events would look like a second leg of the same call. Only UAT test customer numbers use loopback today
 * (infra/freeswitch/conf/dialplan/test-customer.xml); the B leg is never a call of its own
 */
export function isLoopbackHelperLeg(event: FreeSwitchEvent): boolean {
  return event.variable_loopback_leg === 'B';
}

const eventTypes: Record<string, TelephonyCallEventType> = {
  CHANNEL_CREATE: 'call.created',
  CHANNEL_BRIDGE: 'call.answered',
  CHANNEL_HANGUP_COMPLETE: 'call.hangup',
  DTMF: 'call.input',
  DETECTED_SPEECH: 'call.input',
};

/**
 * #562: a call from a trunk (the `pstn-sim` profile or a carrier) is not authenticated with the directory, so it has no
 * `variable_domain_name` at CHANNEL_CREATE — the dialplan sets it before parking for the Router.
 * Use CHANNEL_PARK instead of CHANNEL_CREATE only for calls that have not yet emitted call.created, to avoid duplicates
 */
export function parkedCallAsCreated(
  event: FreeSwitchEvent,
  isKnownCall: (callUuid: string) => boolean,
): FreeSwitchEvent | undefined {
  if (event['Event-Name'] !== 'CHANNEL_PARK') return undefined;
  const callUuid = event['Unique-ID'];
  if (typeof callUuid !== 'string' || callUuid.trim().length === 0) return undefined;
  if (isKnownCall(callUuid.trim())) return undefined;
  return { ...event, 'Event-Name': 'CHANNEL_CREATE' };
}

function requiredString(event: FreeSwitchEvent, key: keyof FreeSwitchEvent): string {
  const value = event[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FreeSwitchNormalizationError(`FreeSWITCH event requires ${key}`);
  }
  return value.trim();
}

export function normalizeFreeSwitchEvent(
  event: FreeSwitchEvent,
  dependencies: FreeSwitchNormalizationDependencies,
): KafkaEventEnvelope<TelephonyCallEvent> {
  const sourceType = requiredString(event, 'Event-Name');
  const type = eventTypes[sourceType];
  if (!type)
    throw new FreeSwitchNormalizationError(`FreeSWITCH event is not supported: ${sourceType}`);

  const callUuid =
    sourceType === 'CHANNEL_BRIDGE'
      ? requiredString(event, 'Bridge-A-Unique-ID')
      : requiredString(event, 'Unique-ID');
  const sipDomain = event.variable_domain_name;
  const tenantId =
    typeof sipDomain === 'string' && sipDomain.trim().length > 0
      ? dependencies.resolveTenantId(sipDomain.trim())
      : dependencies.resolveTenantIdForCall?.(callUuid);
  if (!tenantId) throw new FreeSwitchNormalizationError(`no tenant for SIP domain: ${sipDomain}`);

  const caller = callerIdNumber(event)?.trim();
  if (!caller)
    throw new FreeSwitchNormalizationError('FreeSWITCH event requires Caller-Caller-ID-Number');
  const destination = requiredString(event, 'Caller-Destination-Number');
  const occurredAt = dependencies.now();
  if (Number.isNaN(Date.parse(occurredAt))) {
    throw new FreeSwitchNormalizationError('normalizer clock must return an ISO-8601 timestamp');
  }

  const input =
    sourceType === 'DTMF'
      ? { inputMode: 'DTMF' as const, inputValue: requiredString(event, 'DTMF-Digit') }
      : sourceType === 'DETECTED_SPEECH'
        ? { inputMode: 'VOICE' as const, inputValue: requiredString(event, 'Speech-Result') }
        : {};
  const deliveryId = optionalOpaque(event.variable_dcontact_delivery_id);
  const providerRequestKey = optionalOpaque(event.variable_dcontact_provider_request_key);
  const hangupCause = optionalOpaque(event['Hangup-Cause']);
  const bridgeCause =
    type === 'call.hangup' && deliveryId
      ? optionalOpaque(event.variable_originate_disposition)
      : undefined;

  return {
    eventId: dependencies.eventId(),
    type,
    tenantId,
    occurredAt,
    correlationId: callUuid,
    orderingKey: callUuid,
    payload: {
      callUuid,
      vendor: 'freeswitch',
      telephonyNodeId: dependencies.telephonyNodeId,
      caller,
      destination,
      ...(deliveryId ? { deliveryId } : {}),
      ...(providerRequestKey ? { providerRequestKey } : {}),
      ...(hangupCause ? { hangupCause } : {}),
      ...(bridgeCause && bridgeCause !== 'SUCCESS' ? { bridgeCause } : {}),
      ...input,
    },
  };
}

function optionalOpaque(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/.test(normalized) ? normalized : undefined;
}
