/**
 * E1.14 (#488): coordinator between the embedded dphone's call work (`WorkspaceApp variant="embedded"`) and the host
 *
 * - screen-pop: on an incoming/answered call, request the payload from the server (origin comes from the lease, level lowered by Governance)
 *   then send it to the host only when the server's `hostOrigin` matches the origin the iframe is locked to
 * - activity: wrap-up finished → enqueue in `ActivityOutbox` (resent until ack, idempotent by interactionId)
 * - call ended: the host that was told `dialing` hears how the call ended (`dphone.call.ended`)
 * - click-to-call: `dphone.call` from the host only fills in the number (answers `prefilled`); the agent presses call themselves, which calls the server
 * - messages to the host carry no token and no data beyond what the server sent
 */
import type {
  ActivityMessage,
  CallRequestMessage,
  CallResultMessage,
  DialOutcome,
  DphoneToHostMessage,
  ScreenPopSetting,
} from '@d-contact/dphone-embed';
import type { WorkspaceCallEvent, WorkspaceCallInteraction } from '../workspace-app.js';

export interface EmbedRuntimeDeps {
  apiBaseUrl: string;
  hostOrigin: string;
  screenPopLevel: ScreenPopSetting;
  /** fetch that attaches the token itself (`EmbeddedAuth.fetch`) */
  authorizedFetch(url: string, init: RequestInit): Promise<Response>;
  send(message: DphoneToHostMessage): boolean;
  enqueueActivity(message: ActivityMessage): void;
  requestId(): string;
  now(): Date;
}

type DialEndedEvent = Extract<WorkspaceCallEvent, { type: 'dial.ended' }>;

export type PrefillState =
  | { phase: 'idle' }
  | { phase: 'prefilled'; request: CallRequestMessage }
  | { phase: 'dialing'; request: CallRequestMessage }
  // #1359: the call that was dialled ended without reaching the customer
  | {
      phase: 'unanswered';
      request: CallRequestMessage;
      interactionId: string;
      outcome: DialOutcome;
    }
  | { phase: 'result'; request: CallRequestMessage; result: CallResultMessage };

export class EmbedRuntime {
  private leaseId: string | undefined;
  /** a call that arrived before the lease was obtained — request screen-pop once the lease is obtained */
  private pendingScreenPop: string | undefined;
  private prefill: PrefillState = { phase: 'idle' };
  /** #1359: the call of the dial in progress is already on screen */
  private dialShown = false;
  /** the request behind each dialled call, by interaction, until the host was told how the call ended */
  private readonly dialled = new Map<string, string>();
  /** the request of the newest dial: the next call of its own that shows up belongs to it */
  private newestDial: string | undefined;
  /** calls already on screen: a dial made after that is not theirs (the page was reloaded during the call) */
  private readonly shown = new Set<string>();
  /** calls whose end the Agent was told: the reason that follows only changes the words, if they are still there */
  private readonly told = new Set<string>();
  /** the call ended before the server's answer to the dial arrived: told after it */
  private endedEarly: DialEndedEvent | undefined;
  private readonly listeners = new Set<(state: PrefillState) => void>();

  constructor(private readonly deps: EmbedRuntimeDeps) {}

  get state(): PrefillState {
    return this.prefill;
  }

  subscribe(listener: (state: PrefillState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setLease(leaseId: string | undefined) {
    this.leaseId = leaseId;
    if (leaseId && this.pendingScreenPop) {
      const interactionId = this.pendingScreenPop;
      this.pendingScreenPop = undefined;
      void this.screenPop(interactionId);
    }
  }

  private setPrefill(state: PrefillState) {
    this.prefill = state;
    for (const listener of this.listeners) listener(state);
  }

  private result(
    request: CallRequestMessage,
    status: CallResultMessage['status'],
    reasonCode?: string,
  ): CallResultMessage {
    return {
      v: 1,
      type: 'dphone.call.result',
      requestId: request.requestId,
      status,
      blocked: status === 'blocked' || status === 'rate_limited',
      ...(reasonCode ? { reasonCode } : {}),
    };
  }

  /** `dphone.call` from the host (already through HostChannel) — fills in the number only, does not dial */
  prefillFromHost(request: CallRequestMessage) {
    if (!this.leaseId) {
      this.deps.send(this.result(request, 'unavailable', 'NOT_SIGNED_IN'));
      return;
    }
    if (this.prefill.phase === 'dialing') {
      this.deps.send(this.result(request, 'unavailable', 'BUSY'));
      return;
    }
    // the earlier pending request is replaced → tell the host it was cancelled
    if (this.prefill.phase === 'prefilled') {
      this.deps.send(this.result(this.prefill.request, 'cancelled', 'REPLACED'));
    }
    this.setPrefill({ phase: 'prefilled', request });
    this.deps.send(this.result(request, 'prefilled'));
  }

  /**
   * drops a number that was not dialled, or closes the answer. Once the call is submitted this never cancels it
   * (#1359): a live call ends with Hang up only, so a prompt closed late cannot drop it
   */
  cancel(): void {
    if (this.prefill.phase === 'idle' || this.prefill.phase === 'dialing') return;
    if (this.prefill.phase === 'prefilled') {
      this.deps.send(this.result(this.prefill.request, 'cancelled', 'AGENT_CANCELLED'));
    }
    this.setPrefill({ phase: 'idle' });
  }

  /** #1359: fills the same number in again after a call that did not connect; the Agent still presses call */
  redial(): void {
    if (this.prefill.phase !== 'unanswered') return;
    const request = { ...this.prefill.request, requestId: this.deps.requestId() };
    this.setPrefill({ phase: 'prefilled', request });
  }

  /** the agent presses call — the server decides with Contact Governance */
  async dial(): Promise<void> {
    if (this.prefill.phase !== 'prefilled' || !this.leaseId) return;
    const { request } = this.prefill;
    this.dialShown = false;
    this.newestDial = request.requestId;
    this.endedEarly = undefined;
    this.setPrefill({ phase: 'dialing', request });
    let result: CallResultMessage;
    try {
      const response = await this.deps.authorizedFetch(
        `${this.deps.apiBaseUrl.replace(/\/$/, '')}/api/v1/workspace/agent/click-to-call`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-work-session-lease-id': this.leaseId,
          },
          body: JSON.stringify({ requestId: request.requestId, number: request.number }),
        },
      );
      const body = (await response.json().catch(() => undefined)) as
        { status?: string; hostOrigin?: string; message?: CallResultMessage } | undefined;
      result =
        response.ok && body?.message && body.hostOrigin === this.deps.hostOrigin
          ? body.message
          : this.result(request, 'unavailable', 'SERVER_UNAVAILABLE');
    } catch {
      result = this.result(request, 'unavailable', 'SERVER_UNAVAILABLE');
    }
    this.deps.send(result);
    // refused: no call will show up for it. Without the server's word there may still be one
    if (result.status !== 'dialing' && result.reasonCode !== 'SERVER_UNAVAILABLE')
      this.newestDial = undefined;
    // the call's own card may already be on screen: then there is nothing left for the prompt to say
    this.setPrefill(
      result.status === 'dialing' && this.dialShown
        ? { phase: 'idle' }
        : { phase: 'result', request, result },
    );
    const ended = this.endedEarly as DialEndedEvent | undefined;
    this.endedEarly = undefined;
    if (ended) this.dialEnded(ended);
  }

  onCallEvent(event: WorkspaceCallEvent) {
    if (event.type === 'wrapup.completed') {
      this.deps.enqueueActivity(this.activity(event));
      return;
    }
    if (event.type === 'dial.over' || event.type === 'dial.ended') {
      const ofThisDial =
        this.prefill.phase === 'dialing' &&
        this.dialled.get(event.interaction.id) === this.prefill.request.requestId;
      if (event.type === 'dial.over') {
        if (!ofThisDial) this.unanswered(event.interaction, 'not_connected');
        return;
      }
      if (ofThisDial) this.endedEarly = event;
      else this.dialEnded(event);
      return;
    }
    if (event.interaction.clickToCall) this.takenOver(event.interaction.id);
    // any next call is what the Agent works on now
    else if (this.prefill.phase === 'unanswered') this.setPrefill({ phase: 'idle' });
    void this.screenPop(event.interaction.id);
  }

  /** the live call card takes over from the prompt */
  private takenOver(interactionId: string) {
    this.dialShown = true;
    if (!this.shown.has(interactionId)) {
      if (this.newestDial) this.dialled.set(interactionId, this.newestDial);
      this.newestDial = undefined;
      this.shown.add(interactionId);
    }
    const { prefill } = this;
    if (
      prefill.phase === 'unanswered' ||
      (prefill.phase === 'result' && prefill.result.status === 'dialing')
    )
      this.setPrefill({ phase: 'idle' });
  }

  private dialEnded({ interaction, outcome, superseded }: DialEndedEvent) {
    const requestId = this.dialled.get(interaction.id);
    this.dialled.delete(interaction.id);
    this.shown.delete(interaction.id);
    this.deps.send({
      v: 1,
      type: 'dphone.call.ended',
      ...(requestId ? { requestId } : {}),
      interactionId: interaction.id,
      outcome,
    });
    // the next call is what the Agent looks at: the prompt would take the keyboard from its buttons
    if (outcome === 'connected') return;
    const { prefill } = this;
    if (prefill.phase === 'unanswered' && prefill.interactionId === interaction.id)
      this.setPrefill({ ...prefill, outcome });
    else if (!this.told.has(interaction.id) && !superseded) this.unanswered(interaction, outcome);
    this.told.delete(interaction.id);
  }

  private unanswered({ id, caller: number }: WorkspaceCallInteraction, outcome: DialOutcome) {
    this.told.add(id);
    // a number the host sent meanwhile is what the Agent looks at now
    if (!number || this.prefill.phase === 'prefilled' || this.prefill.phase === 'dialing') return;
    const request: CallRequestMessage = {
      v: 1,
      type: 'dphone.call',
      requestId: this.deps.requestId(),
      number,
    };
    this.setPrefill({ phase: 'unanswered', request, interactionId: id, outcome });
  }

  private async screenPop(interactionId: string) {
    if (this.deps.screenPopLevel === 'off') return;
    if (!this.leaseId) {
      this.pendingScreenPop = interactionId;
      return;
    }
    try {
      const response = await this.deps.authorizedFetch(
        `${this.deps.apiBaseUrl.replace(/\/$/, '')}/api/v1/workspace/agent/screen-pop`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-work-session-lease-id': this.leaseId },
          body: JSON.stringify({ interactionId, requestId: this.deps.requestId() }),
        },
      );
      if (!response.ok) return;
      const body = (await response.json()) as {
        status?: string;
        hostOrigin?: string;
        message?: DphoneToHostMessage;
      };
      // the origin the server bound to the lease must match the host the iframe is locked to, otherwise do not send
      if (body.status === 'sent' && body.message && body.hostOrigin === this.deps.hostOrigin) {
        this.deps.send(body.message);
      }
    } catch {
      // screen-pop is a convenience for the host — failing does not affect the call
    }
  }

  private activity(
    event: Extract<WorkspaceCallEvent, { type: 'wrapup.completed' }>,
  ): ActivityMessage {
    const { interaction } = event;
    const endedAt = interaction.endedAt ?? this.deps.now().toISOString();
    const startedAt = interaction.answeredAt ?? endedAt;
    const durationSeconds = Math.max(
      0,
      Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1_000),
    );
    return {
      v: 1,
      type: 'dphone.activity',
      requestId: this.deps.requestId(),
      interactionId: interaction.id,
      direction: interaction.direction,
      startedAt,
      endedAt,
      durationSeconds,
      disposition: event.disposition,
      ...(interaction.queue
        ? { queue: { id: interaction.queue.id, name: interaction.queue.name } }
        : {}),
    };
  }
}
