/**
 * #1248: runs a published voice flow on a managed call before the call reaches a queue (ADR-042 section 11).
 *
 * - The interpreter (`@d-contact/flow-engine`) is pure. This host loads what it reads, keeps its state in
 *   `flow_runs` and changes the call in the runtime's tenant transaction; what has to happen on the telephone
 *   line is returned as actions, and the runtime performs them only after the transaction has committed.
 * - While the flow runs, the call is an interaction `QUEUED` with no queue and `voice_managed_calls.flow_phase`
 *   is `FLOW`, so nothing offers it to an Agent. Handing it over sets its queue and starts the queue's own wait.
 * - A flow that fails hands the call to the number's own queue, so a caller never stays on a silent line.
 * - A lost action or a lost result never strands a call: every wait of the engine has a time limit.
 */
import { Prisma } from '@d-contact/db';
import {
  activeFlow,
  attachedData,
  FLOW_LIMITS,
  isTerminal,
  linkedNodes,
  maskRun,
  nextWakeAt,
  startRun,
  step,
  type CompiledFlowV1,
  type FlowEnvironment,
  type FlowEvent,
  type FlowRunState,
  type FlowStepResult,
  type QueueStatusSnapshot,
} from '@d-contact/flow-engine';
import { bookFlowCallback } from '@d-contact/dialer';
import {
  TRANSFER_JOIN_GIVE_UP_MS,
  TRANSFER_JOIN_GRACE_MS,
  TRANSFER_PROMPT_SUFFIX,
  TRANSFER_RING_GRACE_MS,
  answerTransfer,
  dialTransfer,
  failOpenTransfers,
  failTransfer,
  joinTransfer,
  openTransfer,
  openTransferOf,
} from './flow-transfer.js';
import { callerPhoneIdentity, loadFlowCustomer, surveyKeyOf } from './flow-customer.js';
import { linkedVoiceFlow } from './flow-subflows.js';
import { callbackRestricted } from './flow-governance.js';
import {
  VOICEMAIL_MIN_SEC,
  VOICEMAIL_PROMPT_SUFFIX,
  VOICEMAIL_RECORD_SUFFIX,
  discardOpenVoicemails,
  discardVoicemail,
  keepVoicemail,
  openVoicemail,
  openVoicemailOf,
  startVoicemailRecording,
  voicemailDuration,
  type VoicemailRow,
} from './flow-voicemail.js';
import {
  loadDataTables,
  loadFlowBusinessHours,
  loadSurveyEnvironment,
  recordSurveyResponse,
} from './flow-environment.js';
import {
  VOICE_BOT_POLL_MS,
  closeVoiceBotSessions,
  stopVoiceBotSessions,
  voiceBotDue,
  voiceBotLeg,
  voiceBotSend,
  type VoiceBotAction,
} from './voice-flow-bot.js';

type Tx = Prisma.TransactionClient;

/** A call may stay inside its flow this long; the line is then ended. */
export const VOICE_FLOW_MAX_SEC = 3_600;
/** A call whose own node has not ended it this long after its limit is closed by any node of the tenant. */
export const VOICE_FLOW_ORPHAN_SEC = 300;
/** Wait of a call a failed flow left to the number's own queue: the total wait of a managed v1 queue. */
export const VOICE_FLOW_FALLBACK_WAIT_SEC = 60;
/** An Agent who did not answer an offer of a waiting flow call is asked again after this time. */
export const VOICE_FLOW_REOFFER_SEC = 60;
/** #1372 6b the least time a call taken back from its queue has for the rest of its flow */
export const VOICE_FLOW_RESUME_MIN_SEC = 120;

export interface ManagedVoiceFlowCall {
  tenantId: string;
  telephonyNodeId: string;
  callUuid: string;
}

/** The telephone line as a flow sees it. Clips are lowercase ids of the tenant's prompt files. */
export interface ManagedVoiceFlowPort {
  /** Answers the call and makes it ready for prompts and keys. */
  answer(call: ManagedVoiceFlowCall): Promise<'DONE' | 'GONE'>;
  /**
   * Replaces whatever plays with the clips; files that cannot be found are skipped, `UNPLAYABLE` = none was
   * found. The end is reported to `ManagedVoiceRuntime.handleFlowEvent` with the token.
   */
  play(
    call: ManagedVoiceFlowCall,
    prompt: { token: string; clips: readonly string[]; tone?: boolean },
  ): Promise<'PLAYING' | 'UNPLAYABLE' | 'GONE'>;
  /**
   * #1372 6c records the caller into the file of the message for at most `maxSec` seconds. Recording goes on in
   * FreeSWITCH until `stopVoicemail`, the limit or the caller hanging up.
   */
  recordVoicemail?(
    call: ManagedVoiceFlowCall,
    voicemail: { voicemailId: string; maxSec: number },
  ): Promise<'RECORDING' | 'GONE'>;
  stopVoicemail?(call: ManagedVoiceFlowCall, voicemailId: string): Promise<void>;
  /** Sound of a waiting call, repeated; a ringing tone when there is no clip. Ends with `WAITING_TOKEN`. */
  wait(call: ManagedVoiceFlowCall, clips: readonly string[]): Promise<'PLAYING' | 'GONE'>;
  stop(call: ManagedVoiceFlowCall): Promise<void>;
  exists(call: ManagedVoiceFlowCall): Promise<boolean>;
  /** Fetches files a call may need soon; never fails. */
  prepare(tenantId: string, clips: readonly string[]): void;
  /**
   * #1365 joins the caller to a voice bot at an outside number over the tenant's outside route. The answer and the
   * end of the bot's leg are reported as `bot.leg`; `UNAVAILABLE` = the call could not be placed at all.
   */
  dialBot?(
    call: ManagedVoiceFlowCall,
    bot: { legUuid: string; sessionId: string; number: string; ringSec: number },
  ): Promise<'DIALING' | 'UNAVAILABLE' | 'GONE'>;
  /** #1365 joins the caller to the bot's leg that answered; false when either is gone. */
  bridgeBot?(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean>;
  /** #1365 ends the bot's leg; the caller stays on the line for the flow. */
  hangupBot?(call: ManagedVoiceFlowCall, legUuid: string): Promise<void>;
  /** #1365 whether the bot's leg is still up (true when it cannot be told) */
  botAlive?(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean>;
  /**
   * #1372 6d calls an outside number over the tenant's outside route; its answer and end come as `bot.leg` like a
   * bot's. `UNAVAILABLE` = the call could not be placed (no route, a number the tenant may not call)
   */
  dialTransfer?(
    call: ManagedVoiceFlowCall,
    transfer: { legUuid: string; number: string; ringSec: number },
  ): Promise<'DIALING' | 'UNAVAILABLE' | 'GONE'>;
  /** #1372 6d joins the caller to the outside leg for good: the caller's line ends with it. False when not joined */
  joinTransfer?(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean>;
  /** #1372 6d whether the outside leg is joined to the caller (throws when the line cannot tell) */
  transferJoined?(call: ManagedVoiceFlowCall, legUuid: string): Promise<boolean>;
}

/** Playback token of the waiting sound; the engine's own tokens never look like this. */
export const WAITING_TOKEN = 'waiting';
/** Playback token of the closing message of a queue wait; nobody waits for its end. */
export const FAREWELL_TOKEN = 'farewell';

export type ManagedVoiceFlowEvent = ManagedVoiceFlowCall &
  (
    | { type: 'digit'; inputId: string; digit: string }
    | { type: 'playback.ended'; token: string; completed: boolean }
    /** #1365 the leg of a voice bot the flow handed the call to */
    | { type: 'bot.leg'; legUuid: string; state: 'answered' | 'ended' }
  );

export type VoiceFlowAction =
  | { type: 'answer' }
  | { type: 'prepare'; clips: readonly string[] }
  /** `tone`: a short tone follows the clips (the start of a message, #1372 6c) */
  | { type: 'play'; token: string; clips: readonly string[]; tone?: boolean }
  | { type: 'wait'; clips: readonly string[] }
  | { type: 'stop' }
  /** #1372 6c a failure to start is answered as `playback.result` of `token`, not ok */
  | { type: 'voicemail.record'; token: string; voicemailId: string; maxSec: number }
  | { type: 'voicemail.stop'; voicemailId: string }
  /** #1372 6d dial the outside number; a call that cannot be placed is answered as `bot.leg` ended */
  | { type: 'transfer.dial'; token: string; legUuid: string; number: string; ringSec: number }
  /** #1372 6d the number answered: join the caller to it; the line's answer comes back as `transfer.leg` */
  | { type: 'transfer.join'; legUuid: string }
  /** #1372 6d a join that was never confirmed: is the caller with the number? Answered as `transfer.leg` */
  | { type: 'transfer.check'; legUuid: string }
  | VoiceBotAction;

export interface VoiceFlowOutcome {
  /**
   * OPEN = the flow waits for the caller; QUEUED = the call now waits in a queue; ENDED = the flow finished the
   * call; FAILED = the flow failed and no queue could take the call, so the caller of this host ends it;
   * TRANSFERRED = the caller is with an outside number (#1372 6d) and the line must be left as it is
   */
  kind: 'OPEN' | 'QUEUED' | 'ENDED' | 'FAILED' | 'TRANSFERRED';
  actions: VoiceFlowAction[];
}

export interface QueueAudio {
  waiting: string[];
  timeout: string[];
}

export function readQueueAudio(value: unknown): QueueAudio {
  const audio = (value ?? {}) as Partial<Record<keyof QueueAudio, unknown>>;
  const clips = (list: unknown) =>
    Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  return { waiting: clips(audio.waiting), timeout: clips(audio.timeout) };
}

/** What a queue `q` with its policy `p` must meet for the managed runtime to route calls to it. */
export const MANAGED_QUEUE_READY = Prisma.sql`q.is_active AND q.voice_config_version=1 AND p.version=1
  AND NOT q.auto_qm_enabled AND q.transcription_mode<>'MANUAL' AND p.skip_timed_out_agent
  AND EXISTS(SELECT 1 FROM queue_skills WHERE tenant_id=q.tenant_id AND queue_id=q.id)
  AND NOT EXISTS(SELECT 1 FROM queue_skills qs JOIN skills s ON s.tenant_id=qs.tenant_id AND s.id=qs.skill_id
    WHERE qs.tenant_id=q.tenant_id AND qs.queue_id=q.id AND (s.team_id IS DISTINCT FROM q.team_id OR qs.min_level NOT BETWEEN 1 AND 5))`;

export interface BoundVoiceFlow {
  flowId: string;
  versionId: string;
  compiled: CompiledFlowV1;
}

interface RunRow {
  id: string;
  interactionId: string;
  flowId: string;
  versionId: string;
  entryId: string;
  state: FlowRunState;
}

const lower = (ids: readonly string[]) => ids.map((id) => id.toLowerCase());

export class ManagedVoiceFlow {
  constructor(
    /** #1126 the deployment may dial outside numbers (VOICE_EXTERNAL_DIALING), as the Dialer reads it */
    private readonly externalDialing = process.env.VOICE_EXTERNAL_DIALING === 'on',
  ) {}

  /** The published voice flow of a number; null = calls go straight to its queue. */
  async bound(tx: Tx, tenantId: string, flowId: string): Promise<BoundVoiceFlow | null> {
    const [row] = await tx.$queryRaw<{ versionId: string; compiled: CompiledFlowV1 }[]>`
      SELECT v.id AS "versionId",v.compiled FROM flows f
      JOIN flow_versions v ON v.tenant_id=f.tenant_id AND v.id=f.published_version_id
      WHERE f.tenant_id=${tenantId}::uuid AND f.id=${flowId}::uuid AND f.family='VOICE' AND v.compiled IS NOT NULL`;
    if (row?.compiled.family !== 'VOICE') return null;
    // #1372 6e a new call takes the published version of each subflow; their prompt files count as the flow's
    const compiled = await linkedVoiceFlow(tx, tenantId, flowId, row.compiled);
    // Deleting a file locks its row and then looks for calls that use it. Holding the rows until this call is
    // stored makes that delete see it. A file being deleted right now is skipped, as if it were gone already
    const clips = lower(compiled.references.promptAssetIds ?? []);
    if (clips.length)
      await tx.$queryRaw`SELECT id FROM prompt_assets WHERE tenant_id=${tenantId}::uuid
        AND id IN (${Prisma.join(clips.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR SHARE SKIP LOCKED`;
    return { flowId, versionId: row.versionId, compiled };
  }

  /** Starts the flow of a call the runtime has just stored in phase `FLOW`. */
  async start(
    tx: Tx,
    input: {
      tenantId: string;
      interactionId: string;
      destinationId: string;
      caller: string;
      destination: string;
      now: Date;
    },
    bound: BoundVoiceFlow,
  ): Promise<VoiceFlowOutcome> {
    const env = await this.environment(
      tx,
      input.tenantId,
      input.interactionId,
      bound.compiled,
      input.now,
    );
    const result = startRun(
      bound.compiled,
      {
        language: 'th',
        system: {
          channel: 'VOICE',
          entryPointId: input.destinationId,
          // no number to compare with when the caller withheld it
          callerNumber: input.caller && input.caller !== 'anonymous' ? input.caller : null,
          dialedNumber: input.destination,
        },
      },
      env,
    );
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO flow_runs(tenant_id,interaction_id,flow_id,flow_version_id,entry_kind,entry_id,status,state)
      VALUES(${input.tenantId}::uuid,${input.interactionId}::uuid,${bound.flowId}::uuid,${bound.versionId}::uuid,
        'VOICE_DESTINATION',${input.destinationId}::uuid,'RUNNING',${JSON.stringify(result.run)}::jsonb)
      RETURNING id`;
    const outcome = await this.apply(
      tx,
      input.tenantId,
      {
        id: row!.id,
        interactionId: input.interactionId,
        flowId: bound.flowId,
        versionId: bound.versionId,
        entryId: input.destinationId,
        state: result.run,
      },
      bound.compiled,
      result,
      env,
    );
    const clips = lower(bound.compiled.references.promptAssetIds ?? []);
    return {
      kind: outcome.kind,
      actions: [{ type: 'answer' }, { type: 'prepare', clips }, ...outcome.actions],
    };
  }

  /** Gives an event to the open run of a call; null when it changed nothing. */
  async deliver(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    now: Date,
    event:
      | FlowEvent
      | { type: 'due' }
      /** #1365 the leg of the voice bot (or #1372 6d of the outside number) answered or ended */
      | { type: 'bot.leg'; legUuid: string; state: 'answered' | 'ended' }
      /**
       * #1372 6d what the line said of the outside leg: joined to the caller, answered but not joined, or never
       * placed (no outside route, a number the tenant may not call)
       */
      | { type: 'transfer.leg'; legUuid: string; state: 'joined' | 'unjoined' | 'unplaced' },
  ): Promise<VoiceFlowOutcome | null> {
    const run = await this.openRun(tx, tenantId, interactionId);
    if (!run) return null;
    const transferring = run.state.wait?.kind === 'TRANSFER';
    if (event.type === 'transfer.leg' && !transferring) return null;
    if (event.type === 'bot.leg' && !transferring) {
      // an end without the bot's report sends the flow on; a kept report is taken when the run is due
      const leg = await voiceBotLeg(tx, tenantId, run, event.legUuid, event.state, now);
      if (leg.wake) await this.rewake(tx, tenantId, run, now);
      return leg.actions.length ? { kind: 'OPEN', actions: leg.actions } : null;
    }
    const compiled = await this.compiledOf(tx, tenantId, run);
    const wait = run.state.wait;
    let engineEvent: FlowEvent | null =
      event.type === 'bot.leg' || event.type === 'transfer.leg'
        ? null
        : event.type !== 'due'
          ? event
          : wait
            ? { type: 'timer', token: wait.token }
            : null;
    const actions: VoiceFlowAction[] = [];
    if (event.type === 'due' && wait?.kind === 'PARTICIPANT') {
      // #1365 a voice bot: its kept answer, the call to dial, or the session's own time limit
      const node = activeFlow(compiled, run.state)?.nodes[wait.nodeId];
      const ringSec =
        (node?.config as { turnTimeoutSec?: number } | undefined)?.turnTimeoutSec ?? 10;
      const bot = await voiceBotDue(tx, tenantId, run, now, ringSec);
      actions.push(...bot.actions);
      if (bot.event) engineEvent = bot.event;
      else if (new Date(wait.expiresAt) > now) {
        await this.rewake(
          tx,
          tenantId,
          run,
          bot.poll ? new Date(now.getTime() + (bot.pollMs ?? VOICE_BOT_POLL_MS)) : null,
        );
        return actions.length ? { kind: 'OPEN', actions } : null;
      }
    }
    // a leg's event reaches here only while a transfer waits (above)
    if (wait?.kind === 'VOICEMAIL' && event.type !== 'bot.leg' && event.type !== 'transfer.leg') {
      const turn = await this.voicemailTurn(tx, tenantId, run, compiled, now, event);
      if (turn === null) return null;
      if (turn) {
        actions.push(...turn.actions);
        if (!turn.event) {
          await this.rewake(tx, tenantId, run, turn.wakeAt ?? null);
          return actions.length ? { kind: 'OPEN', actions } : null;
        }
        engineEvent = turn.event;
      }
    }
    if (wait?.kind === 'TRANSFER') {
      const turn = await this.transferTurn(tx, tenantId, run, now, event);
      if (turn === null) return null;
      if (turn) {
        actions.push(...turn.actions);
        if (!turn.event) {
          await this.rewake(tx, tenantId, run, turn.wakeAt ?? null);
          return actions.length ? { kind: 'OPEN', actions } : null;
        }
        engineEvent = turn.event;
      }
    }
    if (!engineEvent) return null;
    const env = await this.environment(tx, tenantId, run.interactionId, compiled, now);
    const result = step(compiled, run.state, engineEvent, env);
    if (result.ignored) {
      if (event.type === 'due') await this.rewake(tx, tenantId, run, null);
      return actions.length ? { kind: 'OPEN', actions } : null;
    }
    const outcome = await this.apply(tx, tenantId, run, compiled, result, env);
    return { kind: outcome.kind, actions: [...actions, ...outcome.actions] };
  }

  /** #1372 6e the flow of a run as the engine runs it: with the subflow versions it started with. */
  private async compiledOf(tx: Tx, tenantId: string, run: RunRow): Promise<CompiledFlowV1> {
    const { compiled } = (await tx.flowVersion.findFirstOrThrow({
      where: { tenantId, id: run.versionId },
      select: { compiled: true },
    })) as unknown as { compiled: CompiledFlowV1 };
    return linkedVoiceFlow(tx, tenantId, run.flowId, compiled, run.state.pins);
  }

  /** A due run with nothing to do yet: wake it at `at`, or at the time its wait ends. */
  private async rewake(tx: Tx, tenantId: string, run: RunRow, at: Date | null): Promise<void> {
    const wakeAt = at ?? nextWakeAt(run.state);
    await tx.$executeRaw`UPDATE flow_runs SET wake_at=${wakeAt}
      WHERE tenant_id=${tenantId}::uuid AND id=${run.id}::uuid`;
  }

  /** The caller hung up, or the runtime ended the call, while the flow held it; the runtime ends the work. */
  /**
   * #1372 6b the token of the queue step a flow waits at with its call (SUSPENDED), or null when it does not or
   * when the call may not go back to it: a call stays in its flow (queues it went to included) at most
   * VOICE_FLOW_MAX_SEC from the start of the run, and the flow needs VOICE_FLOW_RESUME_MIN_SEC to say anything,
   * so a flow cannot keep a caller in a loop of queues
   */
  async queueWait(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    { resuming = false }: { resuming?: boolean } = {},
  ): Promise<string | null> {
    const run = await this.openRun(tx, tenantId, interactionId);
    if (run?.state.wait?.kind !== 'QUEUED') return null;
    if (resuming) {
      const [row] = await tx.$queryRaw<{ late: boolean }[]>`
        SELECT created_at+${VOICE_FLOW_MAX_SEC - VOICE_FLOW_RESUME_MIN_SEC}*interval '1 second'<=clock_timestamp() AS late
        FROM flow_runs WHERE tenant_id=${tenantId}::uuid AND id=${run.id}::uuid`;
      if (row?.late) return null;
    }
    return run.state.wait.token;
  }

  /** #1372 6b an Agent took the call the flow waited with: the run is over. It never fails the answer */
  async taken(tx: Tx, tenantId: string, interactionId: string, now: Date): Promise<void> {
    const token = await this.queueWait(tx, tenantId, interactionId);
    if (!token) return;
    await tx.$executeRaw`SAVEPOINT voice_flow_taken`;
    try {
      await this.deliver(tx, tenantId, interactionId, now, { type: 'queue.taken', token });
    } catch {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_flow_taken`;
      const run = await this.openRun(tx, tenantId, interactionId);
      if (run) await this.discard(tx, tenantId, run, now, 'STEP_FAILED');
    }
  }

  /**
   * #1372 6b the call leaves the queue for its flow again: no queue, waiting in the flow, until the limit the
   * call has in its flow from the start (queueWait checked there is time left). The caller hangs on; the flow's
   * next step plays to them. Reports find the queue it left in the event and in `metadata.flow.leftQueueId`
   */
  async backToFlow(tx: Tx, tenantId: string, interactionId: string): Promise<void> {
    const run = await this.openRun(tx, tenantId, interactionId);
    if (!run) throw new Error('voice flow run is gone');
    const current = await tx.interaction.findFirstOrThrow({
      where: { tenantId, id: interactionId },
      select: { queueId: true, metadata: true },
    });
    const before = (current.metadata as { flow?: Record<string, unknown> } | null)?.flow ?? {};
    await this.note(tx, tenantId, run, 'interaction.flow_resumed', {
      data: {
        state: 'QUEUED',
        queueId: null,
        agentId: null,
        assignedAt: null,
        offerExpiresAt: null,
      },
      // what was attached for the Agent stays, for the next queue
      flow: {
        ...(before.attached ? { attached: before.attached as Prisma.InputJsonObject } : {}),
        ...(current.queueId ? { leftQueueId: current.queueId } : {}),
      },
      event: { reason: 'QUEUE_WAIT_EXCEEDED', fromQueueId: current.queueId },
    });
    const moved = await tx.$executeRaw`
      UPDATE voice_managed_calls c SET flow_phase='FLOW',current_offer_id=NULL,queue_audio=NULL,
        first_queue_entered_at=stamp.entered,
        preanswer_deadline=least(stamp.entered+interval '1 hour',r.created_at+${VOICE_FLOW_MAX_SEC}*interval '1 second')
      FROM flow_runs r,(SELECT clock_timestamp() AS entered) stamp
      WHERE c.tenant_id=${tenantId}::uuid AND c.interaction_id=${interactionId}::uuid
        AND r.tenant_id=c.tenant_id AND r.id=${run.id}::uuid AND c.flow_phase='QUEUED'`;
    // a call that did not move would wait in no queue with its flow stuck: undo all of it instead
    if (moved !== 1) throw new Error('voice call did not go back to its flow');
  }

  async abandon(tx: Tx, tenantId: string, interactionId: string, now: Date): Promise<void> {
    await tx.$executeRaw`SAVEPOINT voice_flow_abandon`;
    try {
      await this.leaveVoicemail(tx, tenantId, interactionId, now);
      await failOpenTransfers(tx, tenantId, interactionId, 'CALL_ENDED', now);
      await this.deliver(tx, tenantId, interactionId, now, { type: 'abandon' });
    } catch {
      // a run that cannot be stepped any more must not keep the call open
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_flow_abandon`;
      const run = await this.openRun(tx, tenantId, interactionId);
      // the caller left: telephony hangs up the bot's leg with the call (callerGone)
      if (run) await this.discard(tx, tenantId, run, now, 'STEP_FAILED');
    }
  }

  /**
   * Gives the call to the number's own queue without running the flow: flows were switched off while the call
   * was in one, or its step breaks every time. `routed` is false when that queue cannot take it; `actions` hang up
   * the leg of a bot the caller was on (they go before the queue's waiting sound).
   */
  async release(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    now: Date,
    reason: 'FLOWS_OFF' | 'STEP_FAILED',
  ): Promise<{ routed: boolean; actions: VoiceBotAction[] }> {
    const run = await this.openRun(tx, tenantId, interactionId);
    if (!run) return { routed: false, actions: [] };
    const routed = await this.fallback(tx, tenantId, run, now, reason, null);
    const actions = await this.discard(tx, tenantId, run, now, reason);
    return { routed, actions };
  }

  /** Ends a run without the engine; what the caller entered is dropped, as it cannot be masked by the flow. */
  private async discard(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    now: Date,
    reason: string,
  ): Promise<VoiceBotAction[]> {
    const runId = run.id;
    await discardOpenVoicemails(tx, tenantId, run.interactionId, now);
    // #1372 6d an outside leg still ringing or answered is hung up: the caller goes on without it
    const legs = await failOpenTransfers(tx, tenantId, run.interactionId, 'RUN_DROPPED', now);
    await tx.$executeRaw`
      UPDATE flow_runs SET status='FAILED',outcome='FAILED',wake_at=NULL,ended_at=${now},updated_at=${now},
        -- #1372 6e the variables a calling flow keeps while a subflow runs are dropped too
        state=jsonb_set(jsonb_set(jsonb_set(jsonb_set(state,'{status}','"FAILED"'),'{vars}','{}'::jsonb)-'frames',
          '{wait}','null'::jsonb),'{outcome}',
          jsonb_build_object('kind','FAILED','nodeId',state->'nodeId','reason',${reason}::text))
      WHERE tenant_id=${tenantId}::uuid AND id=${runId}::uuid`;
    // #1365 a bot session of the run ends with it: the bot is told and its leg hung up
    return [
      ...legs.map((legUuid) => ({ type: 'bot.hangup' as const, legUuid })),
      ...(await stopVoiceBotSessions(tx, tenantId, run, now)),
    ];
  }

  /** Calls of this node whose flow waits for a key or a playback past its time. */
  async due(tx: Tx, tenantId: string, telephonyNodeId: string, limit = 50): Promise<string[]> {
    const rows = await tx.$queryRaw<{ callUuid: string }[]>`
      SELECT c.call_uuid AS "callUuid" FROM flow_runs r
      JOIN voice_managed_calls c ON c.tenant_id=r.tenant_id AND c.interaction_id=r.interaction_id
      WHERE r.tenant_id=${tenantId}::uuid AND r.entry_kind='VOICE_DESTINATION' AND r.wake_at<=clock_timestamp()
        AND c.telephony_node_id=${telephonyNodeId} AND c.flow_phase='FLOW'
      ORDER BY r.wake_at,r.id LIMIT ${limit}`;
    return rows.map((row) => row.callUuid);
  }

  /** Length of the files that exist, in milliseconds. */
  async durations(
    tx: Tx,
    tenantId: string,
    clips: readonly string[],
  ): Promise<Map<string, number>> {
    if (!clips.length) return new Map();
    const rows = await tx.promptAsset.findMany({
      where: { tenantId, id: { in: [...new Set(clips)] } },
      select: { id: true, durationMs: true },
    });
    return new Map(rows.map((row) => [row.id, row.durationMs]));
  }

  private async openRun(tx: Tx, tenantId: string, interactionId: string): Promise<RunRow | null> {
    const [row] = await tx.$queryRaw<RunRow[]>`
      SELECT id,interaction_id AS "interactionId",flow_id AS "flowId",flow_version_id AS "versionId",
        entry_id AS "entryId",state FROM flow_runs
      WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid
        AND entry_kind='VOICE_DESTINATION' AND ended_at IS NULL FOR NO KEY UPDATE`;
    return row ?? null;
  }

  /** Carries out the engine's effects in order, then stores the run. */
  private async apply(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    compiled: CompiledFlowV1,
    first: FlowStepResult,
    env: FlowEnvironment,
  ): Promise<VoiceFlowOutcome> {
    const actions: VoiceFlowAction[] = [];
    let kind: VoiceFlowOutcome['kind'] = 'OPEN';
    let state = first.run;
    let polling = false;
    const pending = [...first.effects];
    while (pending.length) {
      const effect = pending.shift()!;
      if (effect.type === 'play')
        actions.push({ type: 'play', token: effect.token, clips: lower(effect.clips) });
      else if (effect.type === 'playback.stop') actions.push({ type: 'stop' });
      else if (effect.type === 'participant.send') {
        const bot = await voiceBotSend(tx, tenantId, { ...run, state }, effect, env.now);
        actions.push(...bot.actions);
        // the caller hears ringing while the bot is reached
        if (bot.waiting) {
          actions.push({ type: 'wait', clips: [] });
          polling = true;
        }
        if (bot.event) {
          const next = step(compiled, state, bot.event, env);
          state = next.run;
          pending.push(...next.effects);
        }
      } else if (effect.type === 'enqueue') {
        const queueId =
          (await this.usableQueue(tx, tenantId, effect.queueId)) ??
          (await this.usableQueue(tx, tenantId, effect.fallbackQueueId));
        if (queueId) {
          const waiting = lower(effect.waiting?.clips ?? []);
          await this.handOver(tx, tenantId, run, {
            queueId,
            now: env.now,
            maxWaitSec: effect.waiting?.maxWaitSec ?? VOICE_FLOW_FALLBACK_WAIT_SEC,
            audio: { waiting, timeout: lower(effect.waiting?.timeoutClips ?? []) },
            attached: effect.attached as unknown as Prisma.InputJsonObject,
          });
          kind = 'QUEUED';
          actions.push({ type: 'wait', clips: waiting });
        }
        const next = step(
          compiled,
          state,
          {
            type: 'enqueue.result',
            token: effect.token,
            ok: queueId !== null,
            ...(queueId ? { queueId } : {}),
          },
          env,
        );
        state = next.run;
        pending.push(...next.effects);
      } else if (effect.type === 'callback') {
        const booked = await this.bookCallback(tx, tenantId, run, effect.queueId, env.now);
        const next = step(
          compiled,
          state,
          booked.ok
            ? { type: 'callback.result', token: effect.token, ok: true }
            : { type: 'callback.result', token: effect.token, ok: false, reason: booked.reason },
          env,
        );
        state = next.run;
        pending.push(...next.effects);
      } else if (effect.type === 'voicemail') {
        const opened = await this.openVoicemail(tx, tenantId, run, effect, env.now);
        if (opened.ok)
          actions.push({
            type: 'play',
            token: `${effect.token}${VOICEMAIL_PROMPT_SUFFIX}`,
            clips: lower(effect.clips),
            tone: true,
          });
        else {
          const next = step(
            compiled,
            state,
            { type: 'voicemail.result', token: effect.token, ok: false, reason: opened.reason },
            env,
          );
          state = next.run;
          pending.push(...next.effects);
        }
      } else if (effect.type === 'transfer') {
        // #1372 6d the prompt first; with none the number is dialled at once
        const id = await openTransfer(tx, tenantId, {
          interactionId: run.interactionId,
          token: effect.token,
          number: effect.number,
          ringSec: effect.ringSec,
        });
        if (effect.clips.length)
          actions.push({
            type: 'play',
            token: `${effect.token}${TRANSFER_PROMPT_SUFFIX}`,
            clips: lower(effect.clips),
          });
        else {
          const legUuid = await dialTransfer(tx, tenantId, id, env.now);
          actions.push(
            {
              type: 'transfer.dial',
              token: effect.token,
              legUuid,
              number: effect.number,
              ringSec: effect.ringSec,
            },
            { type: 'wait', clips: [] },
          );
        }
      } else if (effect.type === 'survey') {
        // #1372 6g the call is in the flow: the queue and the Agent, if any, are those it last had
        const work = await tx.interaction.findFirst({
          where: { tenantId, id: run.interactionId },
          select: { queueId: true, agentId: true },
        });
        await recordSurveyResponse(tx, {
          tenantId,
          interactionId: run.interactionId,
          flowId: run.flowId,
          flowVersionId: run.versionId,
          runId: run.id,
          channel: 'VOICE',
          queueId: work?.queueId ?? null,
          agentId: work?.agentId ?? null,
          contactKey: await surveyKeyOf(tx, tenantId, run.interactionId),
          effect,
          now: env.now,
        });
      } else if (effect.type === 'close') {
        await this.complete(tx, tenantId, run, env.now, {
          attached: attachedData(compiled, state) as unknown as Prisma.InputJsonObject,
        });
        kind = 'ENDED';
      }
    }
    if (state.outcome?.kind === 'TRANSFERRED') {
      await this.transferred(tx, tenantId, run, env.now, state.outcome.number, {
        attached: attachedData(compiled, state) as unknown as Prisma.InputJsonObject,
      });
      kind = 'TRANSFERRED';
    }
    if (state.status === 'FAILED') {
      const reason = state.outcome?.kind === 'FAILED' ? state.outcome.reason : 'FAILED';
      const attached = attachedData(compiled, state) as unknown as Prisma.InputJsonObject;
      const routed = await this.fallback(tx, tenantId, run, env.now, reason, attached);
      kind = routed ? 'QUEUED' : 'FAILED';
      if (routed) actions.push({ type: 'wait', clips: [] });
    }
    // the bot's leg goes first, so the caller is off it before the flow plays or queues
    actions.unshift(...(await closeVoiceBotSessions(tx, tenantId, run.id, state, env.now)));
    const terminal = isTerminal(state);
    if (terminal) state = maskRun(compiled, state);
    const waitsForBot = polling && state.wait?.kind === 'PARTICIPANT';
    const wakeAt = terminal
      ? null
      : waitsForBot
        ? new Date(env.now.getTime() + VOICE_BOT_POLL_MS)
        : state.wait?.kind === 'VOICEMAIL'
          ? voicemailPromptDeadline(
              state.wait.expiresAt,
              voicemailMaxSec(compiled, state, state.wait.nodeId),
            )
          : nextWakeAt(state);
    await tx.$executeRaw`
      UPDATE flow_runs SET state=${JSON.stringify(state)}::jsonb,status=${state.status},
        outcome=${state.outcome?.kind ?? null},wake_at=${wakeAt},ended_at=${terminal ? env.now : null},
        updated_at=${env.now}
      WHERE tenant_id=${tenantId}::uuid AND id=${run.id}::uuid`;
    return { kind, actions };
  }

  private async environment(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    compiled: CompiledFlowV1,
    now: Date,
  ): Promise<FlowEnvironment> {
    const clips = lower(compiled.references.promptAssetIds ?? []);
    const lengths = await this.durations(tx, tenantId, clips);
    // a file that is gone is skipped when it is played, so it takes no time
    const promptDurationSec = Object.fromEntries(
      clips.map((id) => [id, (lengths.get(id) ?? 0) / 1_000]),
    );
    const queueStatus: Record<string, QueueStatusSnapshot> = {};
    for (const node of linkedNodes(compiled)) {
      const config = node.config as { kind?: string; queueId?: string };
      if (node.type !== 'CONDITION' || config.kind !== 'QUEUE_STATUS') continue;
      const queueId = String(config.queueId).toLowerCase();
      queueStatus[queueId] ??= await this.queueStatus(tx, tenantId, queueId, now);
    }
    // #1372 6f the tables the flow and its subflows look up
    const dataTables = await loadDataTables(tx, tenantId, compiled.references.dataTableIds);
    return {
      now,
      ...(dataTables ? { dataTables } : {}),
      businessHours: await loadFlowBusinessHours(
        tx,
        tenantId,
        compiled.references.businessHoursIds,
      ),
      queueStatus,
      promptDurationSec,
      // #1372 only a flow with an IDENTIFY step looks the caller up
      ...(compiled.references.identifiesCustomer
        ? { customer: await loadFlowCustomer(tx, tenantId, interactionId) }
        : {}),
      // #1372 6g when the caller was last asked a survey
      ...(await loadSurveyEnvironment(
        tx,
        tenantId,
        compiled.references.asksSurvey,
        compiled.references.asksSurvey ? await surveyKeyOf(tx, tenantId, interactionId) : null,
      )),
    };
  }

  /** Agents who could be offered a call right now, and the calls waiting in the queue. */
  private async queueStatus(
    tx: Tx,
    tenantId: string,
    queueId: string,
    now: Date,
  ): Promise<QueueStatusSnapshot> {
    const [agents] = await tx.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM users u
      JOIN queues q ON q.tenant_id=u.tenant_id AND q.id=${queueId}::uuid AND q.team_id=u.team_id
      JOIN LATERAL(SELECT state FROM agent_state_logs s WHERE s.tenant_id=u.tenant_id AND s.user_id=u.id
        ORDER BY started_at DESC,id DESC LIMIT 1) latest ON true
      WHERE u.tenant_id=${tenantId}::uuid AND u.role='AGENT' AND u.is_active AND u.extension IS NOT NULL
        AND latest.state='AVAILABLE'
        AND NOT EXISTS(SELECT 1 FROM interactions i WHERE i.tenant_id=u.tenant_id AND i.agent_id=u.id
          AND i.state IN ('ASSIGNED','ACTIVE','WRAPUP'))
        AND NOT EXISTS(SELECT 1 FROM queue_skills qs LEFT JOIN agent_skills a ON a.tenant_id=qs.tenant_id
          AND a.skill_id=qs.skill_id AND a.user_id=u.id
          WHERE qs.tenant_id=u.tenant_id AND qs.queue_id=q.id AND (a.user_id IS NULL OR a.level<qs.min_level))`;
    const waiting = await tx.interaction.aggregate({
      where: { tenantId, queueId, channel: 'VOICE', state: { in: ['QUEUED', 'ASSIGNED'] } },
      _count: { _all: true },
      _min: { queuedAt: true },
    });
    const oldest = waiting._min.queuedAt;
    return {
      availableAgents: agents?.count ?? 0,
      waiting: waiting._count._all,
      oldestWaitSec: oldest
        ? Math.max(0, Math.floor((now.getTime() - oldest.getTime()) / 1_000))
        : 0,
    };
  }

  /** A queue the managed runtime can route this call to; null sends the flow out of `failed`. */
  private async usableQueue(tx: Tx, tenantId: string, queueId: string | undefined) {
    if (!queueId) return null;
    const [queue] = await tx.$queryRaw<{ id: string }[]>`
      SELECT q.id FROM queues q JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
      WHERE q.tenant_id=${tenantId}::uuid AND q.id=${queueId}::uuid AND ${MANAGED_QUEUE_READY}
        AND q.voice_wrapup_policy='VOICE_NOTE_V1'`;
    return queue?.id ?? null;
  }

  /** The number's own queue takes the call of a flow that failed. */
  private async fallback(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    now: Date,
    reason: string,
    attached: Prisma.InputJsonObject | null,
  ): Promise<boolean> {
    const entry = await tx.voiceDestination.findFirst({
      where: { tenantId, id: run.entryId },
      select: { queueId: true },
    });
    const queueId = await this.usableQueue(tx, tenantId, entry?.queueId);
    if (!queueId) return false;
    await this.handOver(tx, tenantId, run, {
      queueId,
      now,
      maxWaitSec: VOICE_FLOW_FALLBACK_WAIT_SEC,
      audio: { waiting: [], timeout: [] },
      attached,
      failed: reason,
    });
    return true;
  }

  private async handOver(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    input: {
      queueId: string;
      now: Date;
      maxWaitSec: number;
      audio: QueueAudio;
      attached: Prisma.InputJsonObject | null;
      failed?: string;
    },
  ): Promise<void> {
    await this.note(tx, tenantId, run, 'interaction.queued', {
      data: { queueId: input.queueId, queuedAt: input.now },
      flow: {
        ...(input.attached ? { attached: input.attached } : {}),
        ...(input.failed ? { failed: input.failed } : {}),
      },
      event: { queueId: input.queueId, fromFlow: true },
    });
    await tx.$executeRaw`
      UPDATE voice_managed_calls SET flow_phase='QUEUED',first_queue_entered_at=stamp.entered,
        preanswer_deadline=stamp.entered+${input.maxWaitSec}*interval '1 second',
        queue_audio=${JSON.stringify(input.audio)}::jsonb
      FROM (SELECT ${input.now}::timestamptz AS entered) stamp
      WHERE tenant_id=${tenantId}::uuid AND interaction_id=${run.interactionId}::uuid AND flow_phase='FLOW'`;
  }

  /** The flow finished the call itself: resolved by automation, without an Agent. */
  private async complete(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    now: Date,
    flow: Prisma.InputJsonObject,
  ): Promise<void> {
    const left = await this.leftQueue(tx, tenantId, run.interactionId);
    if (left) {
      // #1372 6b (owner's answer 3) nobody in that queue answered: the queue lost the call, whatever the flow
      // said after; reports and SLA count it there and never as resolved by automation
      await this.note(tx, tenantId, run, 'interaction.abandoned', {
        data: { state: 'ABANDONED', endedAt: now, queueId: left },
        flow: { ...flow, leftQueueId: left },
        event: { reason: 'QUEUE_WAIT_EXCEEDED', queueId: left, endedBy: 'FLOW' },
      });
      return;
    }
    await this.note(tx, tenantId, run, 'interaction.completed', {
      data: { state: 'COMPLETED', endedAt: now },
      flow: { ...flow, resolvedBy: 'AUTOMATION' },
      event: { reason: 'FLOW_ENDED', resolvedBy: 'AUTOMATION' },
    });
  }

  /**
   * #1372 6d the caller is with an outside number: the work is over for the contact center. It is not resolved by
   * automation, and a call a queue lost before is still that queue's loss (owner's answer 3 of 6b)
   */
  private async transferred(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    now: Date,
    number: string,
    flow: Prisma.InputJsonObject,
  ): Promise<void> {
    const left = await this.leftQueue(tx, tenantId, run.interactionId);
    if (left) {
      await this.note(tx, tenantId, run, 'interaction.abandoned', {
        data: { state: 'ABANDONED', endedAt: now, queueId: left },
        flow: { ...flow, leftQueueId: left, transferredTo: number },
        event: {
          reason: 'QUEUE_WAIT_EXCEEDED',
          queueId: left,
          endedBy: 'FLOW',
          transferredTo: number,
        },
      });
      return;
    }
    await this.note(tx, tenantId, run, 'interaction.completed', {
      data: { state: 'COMPLETED', endedAt: now },
      flow: { ...flow, resolvedBy: 'TRANSFER_OUT', transferredTo: number },
      event: { reason: 'FLOW_TRANSFERRED', resolvedBy: 'TRANSFER_OUT', transferredTo: number },
    });
  }

  /** #1372 6b the queue a call in its flow last left because nobody answered in time, or null */
  async leftQueue(tx: Tx, tenantId: string, interactionId: string): Promise<string | null> {
    const work = await tx.interaction.findFirst({
      where: { tenantId, id: interactionId },
      select: { queueId: true, metadata: true },
    });
    const flow = (work?.metadata as { flow?: { leftQueueId?: unknown } } | null)?.flow;
    return !work?.queueId && typeof flow?.leftQueueId === 'string' ? flow.leftQueueId : null;
  }

  /**
   * #1372 6c a message can be left only by a caller who can be called back: the flow says so (`failed`) before
   * the caller speaks in vain
   */
  private async openVoicemail(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    effect: { token: string; queueId: string },
    now: Date,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const caller = await callerPhoneIdentity(tx, tenantId, run.interactionId);
    if (!caller) return { ok: false, reason: 'NO_CUSTOMER_NUMBER' };
    if (await callbackRestricted(tx, tenantId, caller.contactIds, caller.identityId, now))
      return { ok: false, reason: 'RESTRICTED' };
    if (!(await this.usableQueue(tx, tenantId, effect.queueId)))
      return { ok: false, reason: 'QUEUE_UNAVAILABLE' };
    const id = await openVoicemail(tx, tenantId, {
      interactionId: run.interactionId,
      token: effect.token,
      queueId: effect.queueId,
    });
    return id ? { ok: true } : { ok: false, reason: 'NO_LINE' };
  }

  /**
   * #1372 6c what happens on the line while a VOICEMAIL step waits: the end of the prompt starts the recording, `#`
   * or the time limit ends it. Returns the engine event the step ends with, if it does; undefined = the event is
   * the engine's own; null = nothing to do
   */
  /**
   * #1372 6d the step of a TRANSFER on the line: the prompt's end dials the number, its answer joins the caller,
   * the confirmed join ends the step (and the flow), and a leg that ends or rings too long fails it.
   */
  private async transferTurn(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    now: Date,
    event:
      | FlowEvent
      | { type: 'due' }
      | { type: 'bot.leg'; legUuid: string; state: 'answered' | 'ended' }
      | { type: 'transfer.leg'; legUuid: string; state: 'joined' | 'unjoined' | 'unplaced' },
  ): Promise<
    { actions: VoiceFlowAction[]; event?: FlowEvent; wakeAt?: Date | null } | null | undefined
  > {
    const wait = run.state.wait;
    if (wait?.kind !== 'TRANSFER') return undefined;
    const row = await openTransferOf(tx, tenantId, run.interactionId, wait.token);
    const failed = async (reason: string, actions: VoiceFlowAction[] = []) => {
      if (row) await failTransfer(tx, tenantId, row.id, reason, now);
      return {
        actions,
        event: { type: 'transfer.result', token: wait.token, ok: false, reason } as FlowEvent,
      };
    };
    // a late event of a leg after the step ended is dropped; anything else (abandon, the timer) is the engine's
    if (!row)
      return event.type === 'playback.result' ||
        event.type === 'digit' ||
        event.type === 'bot.leg' ||
        event.type === 'transfer.leg'
        ? null
        : undefined;
    const dial = async () => {
      const legUuid = await dialTransfer(tx, tenantId, row.id, now);
      return {
        actions: [
          {
            type: 'transfer.dial',
            token: wait.token,
            legUuid,
            number: row.number,
            ringSec: row.ringSec,
          },
          { type: 'wait', clips: [] },
        ] as VoiceFlowAction[],
        wakeAt: new Date(now.getTime() + row.ringSec * 1_000 + TRANSFER_RING_GRACE_MS),
      };
    };
    const ours = (legUuid: string) => row.legUuid !== null && legUuid === row.legUuid;
    if (event.type === 'playback.result') {
      if (event.token !== `${wait.token}${TRANSFER_PROMPT_SUFFIX}` || row.state !== 'PROMPTING')
        return null;
      // a prompt that could not play does not keep the caller from the number
      return dial();
    }
    if (event.type === 'digit') return null;
    if (event.type === 'bot.leg') {
      if (!ours(event.legUuid)) return null;
      if (event.state === 'ended') return failed('NOT_CONNECTED');
      if (row.state !== 'DIALING') return null;
      await answerTransfer(tx, tenantId, row.id, now);
      return {
        actions: [{ type: 'transfer.join', legUuid: event.legUuid }],
        wakeAt: new Date(now.getTime() + TRANSFER_JOIN_GRACE_MS),
      };
    }
    if (event.type === 'transfer.leg') {
      if (!ours(event.legUuid)) return null;
      if (event.state === 'unplaced') return row.state === 'DIALING' ? failed('NOT_PLACED') : null;
      if (row.state !== 'ANSWERED') return null;
      if (event.state === 'unjoined')
        return failed('JOIN_LOST', [{ type: 'bot.hangup', legUuid: event.legUuid }]);
      await joinTransfer(tx, tenantId, row.id, now);
      return { actions: [], event: { type: 'transfer.result', token: wait.token, ok: true } };
    }
    if (event.type === 'due') {
      if (row.state === 'PROMPTING') {
        // the end of the prompt never came: the caller is not left waiting for it
        return dial();
      }
      const since = row.state === 'DIALING' ? row.dialedAt! : row.answeredAt!;
      const limit =
        since.getTime() +
        (row.state === 'DIALING'
          ? row.ringSec * 1_000 + TRANSFER_RING_GRACE_MS
          : TRANSFER_JOIN_GRACE_MS);
      if (now.getTime() < limit) return { actions: [], wakeAt: new Date(limit) };
      if (row.state === 'DIALING')
        return failed('NOT_ANSWERED', [{ type: 'bot.hangup', legUuid: row.legUuid! }]);
      // the join was never confirmed: the line is asked whether the caller is with the number before anything is
      // hung up. A line that cannot tell for long gives up without cutting a call that may be joined (an unjoined
      // leg ends by itself at its park timeout)
      if (now.getTime() < row.answeredAt!.getTime() + TRANSFER_JOIN_GIVE_UP_MS)
        return {
          actions: [{ type: 'transfer.check', legUuid: row.legUuid! }],
          wakeAt: new Date(now.getTime() + TRANSFER_JOIN_GRACE_MS),
        };
      return failed('JOIN_LOST');
    }
    return undefined;
  }

  private async voicemailTurn(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    compiled: CompiledFlowV1,
    now: Date,
    event: FlowEvent | { type: 'due' },
  ): Promise<
    { actions: VoiceFlowAction[]; event?: FlowEvent; wakeAt?: Date | null } | null | undefined
  > {
    const wait = run.state.wait;
    if (wait?.kind !== 'VOICEMAIL') return undefined;
    const maxSec = voicemailMaxSec(compiled, run.state, wait.nodeId);
    const row = await openVoicemailOf(tx, tenantId, run.interactionId, wait.token);
    const failed = async (reason: string) => {
      if (row) await discardVoicemail(tx, tenantId, row.id, now);
      return {
        actions: [],
        event: { type: 'voicemail.result', token: wait.token, ok: false, reason } as FlowEvent,
      };
    };
    // a late event of the line after the message ended is dropped; anything else is the engine's
    if (!row) return event.type === 'playback.result' || event.type === 'digit' ? null : undefined;
    if (event.type === 'playback.result') {
      if (event.token === `${wait.token}${VOICEMAIL_RECORD_SUFFIX}`) return failed('RECORD_FAILED');
      if (event.token !== `${wait.token}${VOICEMAIL_PROMPT_SUFFIX}` || row.state !== 'PROMPTING')
        return null;
      if (!event.ok) return failed('PROMPT_FAILED');
      await startVoicemailRecording(tx, tenantId, row.id, now);
      return {
        actions: [
          {
            type: 'voicemail.record',
            token: `${wait.token}${VOICEMAIL_RECORD_SUFFIX}`,
            voicemailId: row.id,
            maxSec,
          },
        ],
        // a second past the limit FreeSWITCH stops at
        wakeAt: new Date(now.getTime() + (maxSec + 1) * 1_000),
      };
    }
    if (event.type === 'digit') {
      if (event.digit !== '#' || row.state !== 'RECORDING') return null;
      return this.endVoicemail(tx, tenantId, run, row, maxSec, now, true);
    }
    if (event.type === 'due') {
      if (row.state === 'RECORDING') {
        const limit = row.startedAt!.getTime() + maxSec * 1_000;
        if (now.getTime() >= limit)
          return this.endVoicemail(tx, tenantId, run, row, maxSec, now, true);
        return { actions: [], wakeAt: new Date(limit + 1_000) };
      }
      // the end of the prompt never came: the caller is not left waiting in silence past its length
      const deadline = voicemailPromptDeadline(wait.expiresAt, maxSec);
      if (now.getTime() >= deadline.getTime()) return failed('PROMPT_LOST');
      return { actions: [], wakeAt: deadline };
    }
    return undefined;
  }

  /** Ends the recording and keeps the message with a callback, or drops it. */
  private async endVoicemail(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    row: VoicemailRow,
    maxSec: number,
    now: Date,
    onLine: boolean,
  ): Promise<{ actions: VoiceFlowAction[]; event: FlowEvent }> {
    const actions: VoiceFlowAction[] = onLine
      ? [{ type: 'voicemail.stop', voicemailId: row.id }]
      : [];
    const result = (ok: boolean, reason?: string): FlowEvent =>
      ok
        ? { type: 'voicemail.result', token: row.token, ok: true }
        : { type: 'voicemail.result', token: row.token, ok: false, reason };
    const durationSec = voicemailDuration(row, now, maxSec);
    if (durationSec < VOICEMAIL_MIN_SEC) {
      await discardVoicemail(tx, tenantId, row.id, now);
      return { actions, event: result(false, 'EMPTY') };
    }
    const booked = await this.bookCallback(tx, tenantId, run, row.queueId, now);
    if (!booked.ok) {
      await discardVoicemail(tx, tenantId, row.id, now);
      return { actions, event: result(false, booked.reason) };
    }
    await keepVoicemail(tx, tenantId, {
      voicemailId: row.id,
      callbackId: booked.callbackId,
      durationSec,
      now,
    });
    await tx.interactionEvent.create({
      data: {
        tenantId,
        interactionId: run.interactionId,
        type: 'interaction.voicemail_left',
        payload: {
          voicemailId: row.id,
          callbackId: booked.callbackId,
          queueId: row.queueId,
          durationSec,
        },
      },
    });
    return { actions, event: result(true) };
  }

  /**
   * #1372 6c a caller who hangs up while speaking has left the message: that is how most messages end. One still
   * at its prompt is dropped; the engine then ends the run as abandoned
   */
  private async leaveVoicemail(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    now: Date,
  ): Promise<void> {
    const run = await this.openRun(tx, tenantId, interactionId);
    const wait = run?.state.wait;
    if (!run || wait?.kind !== 'VOICEMAIL') return;
    const row = await openVoicemailOf(tx, tenantId, interactionId, wait.token);
    if (!row) return;
    if (row.state !== 'RECORDING') {
      await discardVoicemail(tx, tenantId, row.id, now);
      return;
    }
    const compiled = await this.compiledOf(tx, tenantId, run);
    const maxSec = voicemailMaxSec(compiled, run.state, wait.nodeId);
    await this.endVoicemail(tx, tenantId, run, row, maxSec, now, false);
  }

  /**
   * #1372 6c books the callback the caller asked for on their own number, for the team of the queue (Dialer writes
   * it). A failure of the write is the step failing by `failed`, not the flow breaking: the caller can still be
   * queued or told so.
   */
  private async bookCallback(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    queueId: string,
    now: Date,
  ): Promise<{ ok: true; callbackId: string } | { ok: false; reason: string }> {
    const caller = await callerPhoneIdentity(tx, tenantId, run.interactionId);
    if (!caller) return { ok: false, reason: 'NO_CUSTOMER_NUMBER' };
    if (await callbackRestricted(tx, tenantId, caller.contactIds, caller.identityId, now))
      return { ok: false, reason: 'RESTRICTED' };
    await tx.$executeRaw`SAVEPOINT voice_flow_callback`;
    try {
      const result = await bookFlowCallback(tx, {
        tenantId,
        interactionId: run.interactionId,
        queueId,
        identityId: caller.identityId,
        customerContactIds: caller.contactIds,
        now,
        externalDialing: this.externalDialing,
      });
      if (result.ok)
        await tx.interactionEvent.create({
          data: {
            tenantId,
            interactionId: run.interactionId,
            type: 'interaction.callback_requested',
            payload: { callbackId: result.callbackId, queueId, existing: result.existing },
          },
        });
      await tx.$executeRaw`RELEASE SAVEPOINT voice_flow_callback`;
      return result.ok
        ? { ok: true, callbackId: result.callbackId }
        : { ok: false, reason: result.reason };
    } catch (error) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_flow_callback`;
      // the kind of failure only: the caller's number is never logged
      const code =
        error instanceof Error ? ((error as { code?: string }).code ?? error.name) : 'UNKNOWN';
      console.warn(`voice flow callback not booked: ${code}`);
      return { ok: false, reason: 'BOOKING_FAILED' };
    }
  }

  /** Changes the interaction, keeps what the flow gathered on it, and writes the event. */
  private async note(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    type: string,
    change: {
      data: Prisma.InteractionUncheckedUpdateInput;
      flow: Prisma.InputJsonObject;
      event: Prisma.InputJsonObject;
    },
  ): Promise<void> {
    const current = await tx.interaction.findFirstOrThrow({
      where: { tenantId, id: run.interactionId },
      select: { metadata: true },
    });
    const flow = { flowId: run.flowId, versionId: run.versionId, runId: run.id, ...change.flow };
    await tx.interaction.update({
      where: { id: run.interactionId, tenantId },
      data: {
        ...change.data,
        metadata: {
          ...(current.metadata as Prisma.JsonObject | null),
          flow,
        } as Prisma.InputJsonObject,
      },
    });
    await tx.interactionEvent.create({
      data: { tenantId, interactionId: run.interactionId, type, payload: change.event },
    });
  }
}

/** the wait's node is one of the flow running now, maybe a subflow (#1372 6e) */
function voicemailMaxSec(
  compiled: CompiledFlowV1,
  run: Pick<FlowRunState, 'frames'>,
  nodeId: string,
): number {
  const node = activeFlow(compiled, run)?.nodes[nodeId];
  return (node?.config as { maxSec?: number } | undefined)?.maxSec ?? 60;
}

/**
 * #1372 6c when the prompt of a VOICEMAIL step should have ended: the engine's limit also holds the time to speak,
 * which is taken off here so a lost end of the prompt is noticed a margin after the prompt's own length.
 */
function voicemailPromptDeadline(expiresAt: string, maxSec: number): Date {
  return new Date(
    new Date(expiresAt).getTime() - (maxSec + FLOW_LIMITS.playbackMarginSec * 2) * 1_000,
  );
}
