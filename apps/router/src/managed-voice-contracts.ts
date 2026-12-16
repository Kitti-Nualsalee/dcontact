export interface ManagedVoiceDirectCommand {
  commandId: string;
  tenantId: string;
  telephonyNodeId: string;
  interactionId: string;
  callUuid: string;
  offerId: string | null;
  blegUuid: string;
  /**
   * #1267 (ADR-043): `transfer.hold` keeps the customer on the line with the waiting sound and takes the Agent's leg
   * off it; `leg.hangup` ends only the Agent's leg. `call.hangup` also ends the customer and never follows a transfer.
   */
  type:
    | 'offer.create'
    | 'call.bridge'
    | 'call.hangup'
    | 'offer.cancel'
    | 'callback.originate'
    | 'transfer.hold'
    | 'leg.hangup';
  /** the request a transfer command belongs to */
  transferId?: string;
  agentId?: string;
  /** #1061 callback.originate only: the customer's internal number dialed once the Agent answers */
  destination?: string;
  /** callback.originate only: the Agent's team may not see the customer, so the Agent's phone must not show the number */
  hideDestination?: true;
  /**
   * offer.create only: the number that called in, for the Agent's phone to show. Added when the command is sent, not
   * stored with it; absent (also from an older Router) = the phone shows a withheld number
   */
  caller?: string;
  agentExtension?: string;
  expiresAt?: string;
  reason?: string;
  /** #1248 call.hangup of a flow call: not before this time, so the caller hears the closing message */
  notBefore?: string;
}

/**
 * Where FreeSWITCH says the customer is after `transfer.hold`: HELD stays without the Agent, WITH_AGENT was not held
 * and still talks to the Agent, GONE has no leg any more.
 */
export type ManagedVoiceHeldCustomer = 'HELD' | 'WITH_AGENT' | 'GONE';

export interface ManagedVoiceDirectPort {
  /** `transfer.hold` is confirmed only together with `customer`; what cannot be read is not confirmed */
  execute(
    command: ManagedVoiceDirectCommand,
  ): Promise<{ confirmed: boolean; customer?: ManagedVoiceHeldCustomer }>;
  readback?(
    command: ManagedVoiceDirectCommand,
  ): Promise<{ callerExists: boolean; blegExists: boolean }>;
}

export interface ManagedVoiceEvent {
  tenantId: string;
  telephonyNodeId: string;
  callUuid: string;
  type: 'call.created' | 'call.answered' | 'call.bridge' | 'call.hangup';
  destination?: string;
  caller?: string;
  offerId?: string;
  agentId?: string;
  blegUuid?: string;
  /** Which side ended a bridged call, from the SIP hangup disposition; absent when it cannot be told */
  hangupInitiator?: 'caller' | 'agent';
}

export interface ManagedVoiceResult {
  interactionId: string;
  status: 'QUEUED' | 'ASSIGNED' | 'ACTIVE' | 'WRAPUP' | 'COMPLETED' | 'ABANDONED';
  agentId?: string;
  /** #1248: the call is (or was) in a voice flow, so its keys and playback events belong to the runtime */
  flow?: true;
}

export interface ManagedVoiceTransferRequest {
  tenantId: string;
  /** chosen by the requester: asking again with the same id answers with the same request */
  transferId: string;
  interactionId: string;
  agentId: string;
  targetQueueId: string;
  note?: string;
}

/**
 * A queue a call can be sent to. FREE: an Agent waits for work. BUSY: Agents are at work, none of them free. The rest
 * take no call: OFF is not set up for calls now, CLOSED is outside its hours, UNSTAFFED has nobody else at work.
 */
export interface ManagedVoiceTransferTarget {
  queueId: string;
  name: string;
  state: 'FREE' | 'BUSY' | 'CLOSED' | 'UNSTAFFED' | 'OFF';
}

/**
 * NOT_ACTIVE: the Agent does not hold this call. NOT_SUPPORTED: a call the Agent dialed. TRANSFER_OPEN: another
 * request is under way.
 */
export type ManagedVoiceTransferRefusal = 'NOT_ACTIVE' | 'NOT_SUPPORTED' | 'TRANSFER_OPEN';

export type ManagedVoiceTransferAnswer =
  /** the request as it is stored; FAILED with TARGET_NOT_READY leaves the call as it was */
  | {
      status: 'REQUESTED' | 'COMPLETED' | 'FAILED' | 'AGENT_LEFT' | 'CUSTOMER_LEFT';
      reason?: string;
    }
  /**
   * Nothing was stored. TARGET_UNKNOWN: no such managed queue, or the queue of the call. ID_IN_USE: the id belongs to another
   * request.
   */
  | { refused: ManagedVoiceTransferRefusal | 'TARGET_UNKNOWN' | 'ID_IN_USE' };
