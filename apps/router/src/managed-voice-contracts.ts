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
   * `consult.create` rings a second Agent while the customer waits, `consult.bridge` joins the two Agents, and
   * `transfer.bridge` joins the customer to the Agent of the command: the second, or with `back` the first again.
   */
  type:
    | 'offer.create'
    | 'call.bridge'
    | 'call.hangup'
    | 'offer.cancel'
    | 'callback.originate'
    | 'transfer.hold'
    | 'consult.create'
    | 'consult.bridge'
    | 'transfer.bridge'
    | 'leg.hangup';
  /** the request a transfer command belongs to */
  transferId?: string;
  /**
   * transfer.hold: the Agent stays to talk to a second Agent, so the recording is paused, not closed. leg.hangup: that
   * Agent is off the call now, and their paused recording is to be closed
   */
  consult?: true;
  /** consult.create and consult.bridge: the leg of the first Agent; `blegUuid` is the leg of the second */
  firstLegUuid?: string;
  /** transfer.bridge only: the customer goes back to the first Agent, whose recording goes on */
  back?: true;
  /** call.bridge only: the customer is with this Agent already, by a transfer: only the recording is to start */
  takenOver?: true;
  agentId?: string;
  /** #1061 callback.originate only: the customer's internal number dialed once the Agent answers */
  destination?: string;
  /** callback.originate only: the Agent's team may not see the customer, so the Agent's phone must not show the number */
  hideDestination?: true;
  /**
   * consult.create: the extension of the first Agent. offer.create: the number that called in, for the Agent's phone to show. Added when the command is sent, not
   * stored with it; absent (also from an older Router) = the phone shows a withheld number
   */
  caller?: string;
  /**
   * consult.create: the customer's number is withheld or unknown, so the second Agent's phone must not take it from the
   * customer's leg when the two are joined. Added when the command is sent, like `caller`
   */
  customerWithheld?: true;
  agentExtension?: string;
  expiresAt?: string;
  reason?: string;
  /** #1248 call.hangup of a flow call: not before this time, so the caller hears the closing message */
  notBefore?: string;
}

/**
 * Where FreeSWITCH says the customer is after `transfer.hold` or `transfer.bridge`: HELD waits without an Agent,
 * WITH_AGENT talks to the Agent of the command, GONE has no leg any more.
 */
export type ManagedVoiceHeldCustomer = 'HELD' | 'WITH_AGENT' | 'GONE';

export interface ManagedVoiceDirectPort {
  /**
   * `transfer.hold` and `transfer.bridge` are confirmed only together with `customer`; what cannot be read is not
   * confirmed
   */
  execute(
    command: ManagedVoiceDirectCommand,
  ): Promise<{ confirmed: boolean; customer?: ManagedVoiceHeldCustomer }>;
  /** `blegAnswered` is told only for the commands that ring an Agent, and only when it is so */
  readback?(
    command: ManagedVoiceDirectCommand,
  ): Promise<{ callerExists: boolean; blegExists: boolean; blegAnswered?: true }>;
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
  /**
   * call.answered only: read from FreeSWITCH after a restart instead of told by it. FreeSWITCH ends a phone that is not
   * answered in the time of the offer, so a leg that is answered was answered in time, however late it is read
   */
  recovered?: true;
  /**
   * call.hangup of the leg of an offer only: FreeSWITCH could not reach the phone (for example it is not registered),
   * so it never rang and nobody declined it. Its value is the cause FreeSWITCH gave
   */
  unreached?: string;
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

/** #1267: the Agent wants to talk to another Agent first, while the customer waits */
export type ManagedVoiceConsultRequest = Omit<ManagedVoiceTransferRequest, 'targetQueueId'> & {
  targetAgentId: string;
};

/**
 * COMPLETE: the first Agent hands the customer over. RETURN: the first Agent goes back to the customer. LEAVE: the
 * second Agent does not take the call, or ends the talk.
 */
export type ManagedVoiceConsultAction = 'COMPLETE' | 'RETURN' | 'LEAVE';

/** An Agent who can be asked first. Only FREE ones can; AWAY is at work but takes no calls now. */
export interface ManagedVoiceConsultTarget {
  agentId: string;
  name: string;
  teamName: string | null;
  state: 'FREE' | 'BUSY' | 'AWAY' | 'OFFLINE';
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
      status:
        | 'REQUESTED'
        | 'RINGING'
        | 'TALKING'
        | 'COMPLETING'
        | 'RETURNING'
        | 'COMPLETED'
        | 'RETURNED'
        | 'FAILED'
        | 'AGENT_LEFT'
        | 'CUSTOMER_LEFT';
      reason?: string;
    }
  /**
   * Nothing was stored. TARGET_UNKNOWN: no such managed queue or Agent, or the one the call has. ID_IN_USE: the id belongs to another
   * request.
   */
  | { refused: ManagedVoiceTransferRefusal | 'TARGET_UNKNOWN' | 'ID_IN_USE' };
