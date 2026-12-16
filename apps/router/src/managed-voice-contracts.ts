export interface ManagedVoiceDirectCommand {
  commandId: string;
  tenantId: string;
  telephonyNodeId: string;
  interactionId: string;
  callUuid: string;
  offerId: string | null;
  blegUuid: string;
  type: 'offer.create' | 'call.bridge' | 'call.hangup' | 'offer.cancel' | 'callback.originate';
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

export interface ManagedVoiceDirectPort {
  execute(command: ManagedVoiceDirectCommand): Promise<{ confirmed: boolean }>;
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
