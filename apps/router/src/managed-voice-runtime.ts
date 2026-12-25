import { randomUUID } from 'node:crypto';
import {
  Prisma,
  PrismaClient,
  refuseBlockedCaller,
  withTenantDatabaseTransaction,
  type QueueRoutingStrategy,
} from '@d-contact/db';
import {
  isWithinBusinessHours,
  type BusinessHoursSchedule,
  type DtmfKey,
} from '@d-contact/flow-engine';
import { loadFlowBusinessHours } from './flow-environment.js';
import { recordVoiceHandlingAttribution } from './handling-attribution.js';
import {
  FAREWELL_TOKEN,
  MANAGED_QUEUE_READY,
  ManagedVoiceFlow,
  readQueueAudio,
  VOICE_FLOW_MAX_SEC,
  VOICE_FLOW_ORPHAN_SEC,
  VOICE_FLOW_REOFFER_SEC,
  WAITING_TOKEN,
  type BoundVoiceFlow,
  type ManagedVoiceFlowCall,
  type ManagedVoiceFlowEvent,
  type ManagedVoiceFlowPort,
  type VoiceFlowAction,
  type VoiceFlowOutcome,
} from './managed-voice-flow.js';
import type {
  ManagedVoiceConsultAction,
  ManagedVoiceConsultRequest,
  ManagedVoiceConsultTarget,
  ManagedVoiceDirectCommand,
  ManagedVoiceDirectPort,
  ManagedVoiceEvent,
  ManagedVoiceHeldCustomer,
  ManagedVoiceResult,
  ManagedVoiceTransferAnswer,
  ManagedVoiceTransferRefusal,
  ManagedVoiceTransferRequest,
  ManagedVoiceTransferTarget,
} from './managed-voice-contracts.js';
import { MISSED_OFFERS_STATE_REASON, missedOfferLimitReached } from './missed-offers.js';

interface ManagedCall {
  interactionId: string;
  state: ManagedVoiceResult['status'];
  agentId: string | null;
  /** null while a flow holds the call */
  queueId: string | null;
  callUuid: string;
  telephonyNodeId: string;
  firstQueueEnteredAt: Date;
  preanswerDeadline: Date;
  currentOfferId: string | null;
  terminalReason: string | null;
  /** AM2.1: the call already moved once to a backup queue */
  overflowed: boolean;
  /** #1061: CALLBACK = the Agent leg is dialed first and bridged to `destination` once answered */
  kind: 'INBOUND' | 'CALLBACK';
  destination: string | null;
  /** the number that called in, as the switch reported it */
  caller: string | null;
  /** #1267: 1 = the call as it came in, then one more per transfer */
  segment: number;
  /**
   * #1248: FLOW = a flow holds the answered call, QUEUED = a flow handed it to a queue.
   * #1267: TRANSFERRED = an Agent handed it on; the caller is answered, the rest goes as for a call without a flow
   */
  flowPhase: 'FLOW' | 'QUEUED' | 'TRANSFERRED' | null;
  queueAudio: unknown;
  /** what must happen on the line once the transaction has committed; never read from the database */
  actions?: VoiceFlowAction[];
}

/**
 * #1267: whether a colleague asks Agent `u` about a call, or the leg of that talk is still there. Asked as well as the
 * state of the Agent, because a Supervisor can set that to AVAILABLE meanwhile.
 */
const CONSULTED_AGENT = Prisma.sql`(EXISTS(SELECT 1 FROM voice_transfers consult
    WHERE consult.tenant_id=u.tenant_id AND consult.target_agent_id=u.id AND consult.ended_at IS NULL)
  OR EXISTS(SELECT 1 FROM voice_managed_commands consult
    WHERE consult.tenant_id=u.tenant_id AND consult.status='PENDING' AND consult.command_type='leg.hangup'
      AND consult.offer_id IS NULL AND consult.payload->>'agentId'=u.id::text))`;

/**
 * #1316: an Agent who takes calls on a D-Phone, and whose D-Phone says it is not registered for SIP: it cannot ring.
 * An Agent without one takes calls in the browser, which tells the server nothing about its registration.
 */
const PHONE_NOT_REGISTERED = Prisma.sql`EXISTS(SELECT 1 FROM agent_work_session_leases lease
    JOIN agent_voice_devices device ON device.tenant_id=lease.tenant_id AND device.id=lease.voice_device_id
  WHERE lease.tenant_id=u.tenant_id AND lease.user_id=u.id AND lease.released_at IS NULL
    AND COALESCE(device.status->>'sip','')<>'REGISTERED')`;

/** #1316: a phone that could not be reached is tried again after this, by any call */
const UNREACHED_REST_SECONDS = 5;
/** and no more often than this in a minute, so one that stays away does not keep a call from the others */
const UNREACHED_PER_MINUTE = 3;

/** #1267: how long a transfer waits for Telephony to say where the customer is */
const HOLD_LIMIT_SECONDS = 20;
/** how long the phone of the second Agent rings */
const CONSULT_RING_SECONDS = 20;
/** how long the customer waits at most while the two Agents talk; the Workspace warns a minute before */
const CONSULT_HOLD_SECONDS = 300;

const CALL_COLUMNS = Prisma.sql`i.id AS "interactionId",i.state,i.agent_id AS "agentId",i.queue_id AS "queueId",
  c.call_uuid AS "callUuid",c.telephony_node_id AS "telephonyNodeId",c.first_queue_entered_at AS "firstQueueEnteredAt",
  c.preanswer_deadline AS "preanswerDeadline",c.current_offer_id AS "currentOfferId",c.terminal_reason AS "terminalReason",
  c.kind,c.destination,c.segment,i.metadata->>'caller' AS "caller",c.overflow_from_queue_id IS NOT NULL AS "overflowed",c.flow_phase AS "flowPhase",c.queue_audio AS "queueAudio"`;

/** AM2.1: how a managed queue offers its calls, read when it is applied: it cannot change while calls are open. */
interface QueueDistribution {
  offerTimeoutSec: number;
  noAnswerRestSec: number;
  overflowQueueId: string | null;
  routingStrategy: QueueRoutingStrategy;
  /** AM2.6: seconds of waiting after which `skillRelaxBy` lower skill levels are enough; 0 = never */
  skillRelaxAfterSec: number;
  skillRelaxBy: number;
}

/** AM2.3: whether a queue takes calls now, and where a call goes that it does not take. */
interface QueueHours {
  open: boolean;
  /** with `open` false: `null` ends the call */
  closedQueueId: string | null;
}

/** Which of the Agents who may take the call is asked first. */
const AGENT_ORDER: Record<QueueRoutingStrategy, Prisma.Sql> = {
  LONGEST_AVAILABLE_IDLE: Prisma.sql`(SELECT max(started_at) FROM agent_state_logs s WHERE s.tenant_id=u.tenant_id AND s.user_id=u.id)`,
  LONGEST_SINCE_LAST_INTERACTION: Prisma.sql`(SELECT max(ended_at) FROM interactions done WHERE done.tenant_id=u.tenant_id AND done.agent_id=u.id) NULLS FIRST`,
  ROUND_ROBIN: Prisma.sql`(SELECT max(assigned_at) FROM voice_managed_offers asked WHERE asked.tenant_id=u.tenant_id AND asked.agent_id=u.id) NULLS FIRST`,
};

interface ManagedOffer {
  id: string;
  interactionId: string;
  agentId: string;
  agentExtension: string;
  blegUuid: string;
  expiresAt: Date;
  outcome: string;
}

/** #1267: what the commands and steps of a request need of it */
interface CallTransfer {
  id: string;
  kind: string;
  status: string;
  fromInteractionId: string;
  targetQueueId: string | null;
  targetAgentId: string | null;
  customerHeldAt: Date | null;
  consultExtension: string | null;
  consultLegUuid: string | null;
  consultExpiresAt: Date | null;
}

/** without hours, or with hours that cannot be read, the queue is open: they must not turn every caller away */
function isOpen(schedule: BusinessHoursSchedule | undefined, now: Date): boolean {
  try {
    return !schedule || isWithinBusinessHours(schedule, now);
  } catch {
    return true;
  }
}

/**
 * How long a leg of a talking call must be gone before the runtime ends the call by itself. Its hangup event says who
 * hung up and normally arrives within milliseconds; this is only for an event that was lost.
 */
const MISSING_LEG_MS = 2000;

export class ManagedVoiceRuntime {
  constructor(
    private readonly database: PrismaClient,
    private readonly directPort: ManagedVoiceDirectPort,
    private readonly dispatchDatabase: PrismaClient,
    /** #1248: the line as voice flows use it; absent = numbers bound to a flow go straight to their queue */
    private readonly flowPort?: ManagedVoiceFlowPort,
    /** A flow broke and its caller was sent to the queue of the number; never given what the caller entered. */
    private readonly onFlowError: (message: string, error: unknown) => void = () => undefined,
    /** for tests */
    private readonly missingLegMs = MISSING_LEG_MS,
  ) {}

  private readonly flow = new ManagedVoiceFlow();
  /** Work on one call whose actions must reach the line in the order their transactions committed. */
  private readonly lines = new Map<string, Promise<unknown>>();
  /** Calls in a queue whose waiting sound could not be started; `tick` starts it again. */
  private readonly silent = new Map<string, ManagedVoiceFlowCall>();
  /** Talking calls with a leg that was gone when last read: which legs, and since when (`performance.now()`). */
  private readonly missing = new Map<
    string,
    { tenantId: string; telephonyNodeId: string; legs: string; since: number }
  >();

  async heartbeat(tenantId: string, telephonyNodeId: string, ttlMs = 15000): Promise<void> {
    if (!this.directPort.readback) throw new Error('MANAGED_VOICE_READBACK_NOT_WIRED');
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60000)
      throw new Error('invalid readiness TTL');
    await withTenantDatabaseTransaction(this.database, tenantId, async (transaction) => {
      await transaction.$executeRaw`INSERT INTO voice_managed_runtime_readiness(tenant_id,telephony_node_id,version,direct_wired,expires_at)
        VALUES(${tenantId}::uuid,${telephonyNodeId},1,true,clock_timestamp()+${ttlMs}*interval '1 millisecond')
        ON CONFLICT(tenant_id,telephony_node_id) DO UPDATE SET version=1,direct_wired=true,
        expires_at=excluded.expires_at,updated_at=clock_timestamp()`;
    });
  }

  async handle(event: ManagedVoiceEvent): Promise<ManagedVoiceResult | null> {
    return this.inOrder(event, async () => {
      const { result, actions } = await this.record(event);
      await this.perform(event, actions);
      return result;
    });
  }

  private async record(
    event: ManagedVoiceEvent,
  ): Promise<{ result: ManagedVoiceResult | null; actions: VoiceFlowAction[] }> {
    return this.transaction(event.tenantId, async (transaction) => {
      let call = await this.findCall(
        transaction,
        event.tenantId,
        event.callUuid,
        event.telephonyNodeId,
      );
      if (!call && event.type === 'call.created') call = await this.createCall(transaction, event);
      // stored by an earlier try whose answer was lost: the line may not have been answered yet
      else if (call && event.type === 'call.created') this.resume(call);
      if (!call) return { result: null, actions: [] };
      const now = await this.now(transaction);
      const consult = await this.consultOf(transaction, event, call);
      if (consult) {
        await this.consultEvent(transaction, event, call, consult, now);
      } else if (event.type === 'call.created') {
        await this.advance(transaction, event.tenantId, call, now);
      } else if (event.type === 'call.answered' || event.type === 'call.bridge') {
        await this.answer(transaction, event, call, now);
      } else {
        await this.hangup(transaction, event, call, now);
      }
      const latest = await transaction.interaction.findFirstOrThrow({
        where: { tenantId: event.tenantId, id: call.interactionId },
        select: { id: true, state: true, agentId: true },
      });
      return {
        result: {
          interactionId: latest.id,
          status: latest.state,
          ...(latest.agentId ? { agentId: latest.agentId } : {}),
          ...(call.flowPhase ? { flow: true as const } : {}),
        },
        actions: call.actions ?? [],
      };
    });
  }

  /** #1248: a key the caller pressed, or the end of a sound, on a call in a flow. Other calls are left alone. */
  async handleFlowEvent(event: ManagedVoiceFlowEvent): Promise<void> {
    await this.inOrder(event, async () => {
      const actions = await this.flowTurn(event, async (transaction, call, now) => {
        if (event.type === 'bot.leg')
          return this.deliver(transaction, event.tenantId, call, now, {
            type: 'bot.leg',
            legUuid: event.legUuid,
            state: event.state,
          });
        if (event.type === 'digit') {
          if (!/^[0-9*#]$/.test(event.digit)) return;
          return this.deliver(transaction, event.tenantId, call, now, {
            type: 'digit',
            inputId: event.inputId,
            digit: event.digit as DtmfKey,
          });
        }
        if (event.token === FAREWELL_TOKEN) return;
        if (event.token === WAITING_TOKEN) {
          // the sound ends by itself only at the end of its files; a call an Agent took is no longer waiting
          if (event.completed && call.flowPhase !== 'FLOW')
            this.act(call, { type: 'wait', clips: readQueueAudio(call.queueAudio).waiting });
          return;
        }
        return this.deliver(transaction, event.tenantId, call, now, {
          type: 'playback.result',
          token: event.token,
          ok: true,
        });
      });
      // #1365 a bot's leg that answered for no flow waiting on it (the flow or the call moved on) is hung up
      if (
        event.type === 'bot.leg' &&
        event.state === 'answered' &&
        !actions.some(
          (action) =>
            (action.type === 'bot.bridge' || action.type === 'transfer.join') &&
            action.legUuid === event.legUuid,
        )
      )
        actions.push({ type: 'bot.hangup', legUuid: event.legUuid });
      await this.perform(event, actions);
    });
  }

  /**
   * #1248: after a restart of the telephony node. Ends the flow calls whose caller left meanwhile and resumes the
   * others. Calls that cannot be checked now are returned, to be tried again.
   */
  async recoverFlowCalls(calls: readonly ManagedVoiceFlowCall[]): Promise<ManagedVoiceFlowCall[]> {
    const port = this.flowPort;
    if (!port) return [];
    const failed: ManagedVoiceFlowCall[] = [];
    for (const call of calls) {
      try {
        await this.inOrder(call, async () => {
          if (!(await port.exists(call))) {
            await this.record({ ...call, type: 'call.hangup' });
            return;
          }
          await this.resumeLine(call);
        });
      } catch {
        failed.push(call);
      }
    }
    return failed;
  }

  /**
   * After a restart of the telephony node: nobody was told what happened to the phones that rang meanwhile. Reads every
   * offer and consult that still waits for its answer, and takes the answer (or the end of the customer) as if it was
   * told now. To run before `tick` ends offers whose time has passed. Returns the calls that could not be read.
   */
  async recoverRinging(
    tenantId: string,
    telephonyNodeId: string,
  ): Promise<{ callUuid: string; error: unknown }[]> {
    if (!this.directPort.readback) return [];
    const ringing = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      (transaction) => transaction.$queryRaw<{ payload: ManagedVoiceDirectCommand }[]>`
      SELECT cmd.payload FROM voice_managed_calls c
      JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id AND i.state='ASSIGNED'
      JOIN voice_managed_offers o ON o.tenant_id=c.tenant_id AND o.id=c.current_offer_id AND o.outcome='PENDING'
      JOIN voice_managed_commands cmd ON cmd.tenant_id=c.tenant_id AND cmd.offer_id=o.id AND cmd.command_type IN ('offer.create','callback.originate')
      WHERE c.tenant_id=${tenantId}::uuid AND c.telephony_node_id=${telephonyNodeId}
      UNION ALL
      SELECT cmd.payload FROM voice_transfers t
      JOIN voice_managed_commands cmd ON cmd.tenant_id=t.tenant_id AND cmd.transfer_id=t.id AND cmd.command_type='consult.create'
      WHERE t.tenant_id=${tenantId}::uuid AND cmd.telephony_node_id=${telephonyNodeId} AND t.ended_at IS NULL AND t.status='RINGING'`,
    );
    const unread: { callUuid: string; error: unknown }[] = [];
    for (const { payload } of ringing) {
      const { callUuid, type, agentId, blegUuid } = payload;
      const call = { tenantId, telephonyNodeId, callUuid };
      try {
        const actual = await this.directPort.readback(payload);
        // the customer of a callback is dialed only after the Agent answered; of a consult, `reconcileActive` reads both
        if (type === 'offer.create' && !actual.callerExists)
          await this.handle({ ...call, type: 'call.hangup', hangupInitiator: 'caller' });
        else if (actual.blegAnswered)
          await this.handle({
            ...call,
            type: 'call.answered',
            offerId: payload.offerId!,
            agentId,
            blegUuid,
            recovered: true,
          });
      } catch (error) {
        unread.push({ callUuid, error });
      }
    }
    return unread;
  }

  private async resumeLine(line: ManagedVoiceFlowCall) {
    await this.perform(
      line,
      await this.flowTurn(line, async (_transaction, call) => this.resume(call)),
    );
  }

  /**
   * Repeats what may have been lost on the line: the waiting sound of a call in a queue, or the answer of a call
   * in its flow. A prompt that was lost or ended unseen is left to the time limit of the flow's current step.
   */
  private resume(call: ManagedCall) {
    if (call.flowPhase === 'FLOW') this.act(call, { type: 'answer' });
    else if (call.flowPhase && (call.state === 'QUEUED' || call.state === 'ASSIGNED'))
      this.act(call, { type: 'wait', clips: readQueueAudio(call.queueAudio).waiting });
  }

  private inOrder<Result>(
    { callUuid }: ManagedVoiceFlowCall,
    work: () => Promise<Result>,
  ): Promise<Result> {
    // only flows act on the line right after a commit; without them events need no order of their own
    if (!this.flowPort) return work();
    const next = (this.lines.get(callUuid) ?? Promise.resolve()).then(work, work);
    this.lines.set(callUuid, next);
    const done = () => {
      if (this.lines.get(callUuid) === next) this.lines.delete(callUuid);
    };
    void next.then(done, done);
    return next;
  }

  /** One transaction on a flow call that still waits for its flow or for an Agent; returns the line actions. */
  private async flowTurn(
    { tenantId, callUuid, telephonyNodeId }: ManagedVoiceFlowCall,
    work: (transaction: Prisma.TransactionClient, call: ManagedCall, now: Date) => Promise<void>,
  ): Promise<VoiceFlowAction[]> {
    return this.transaction(tenantId, async (transaction) => {
      const call = await this.findCall(transaction, tenantId, callUuid, telephonyNodeId);
      if (!call?.flowPhase || (call.state !== 'QUEUED' && call.state !== 'ASSIGNED')) return [];
      await work(transaction, call, await this.now(transaction));
      return call.actions ?? [];
    });
  }

  private act(call: ManagedCall, ...actions: VoiceFlowAction[]) {
    (call.actions ??= []).push(...actions);
  }

  private async deliver(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    now: Date,
    event: Parameters<ManagedVoiceFlow['deliver']>[4],
  ) {
    if (call.flowPhase !== 'FLOW') return;
    await transaction.$executeRaw`SAVEPOINT voice_flow_step`;
    try {
      const outcome = await this.flow.deliver(
        transaction,
        tenantId,
        call.interactionId,
        now,
        event,
      );
      if (outcome) await this.settle(transaction, tenantId, call, outcome, now);
    } catch (error) {
      // the same step would break again every second while the caller hears nothing
      await transaction.$executeRaw`ROLLBACK TO SAVEPOINT voice_flow_step`;
      this.onFlowError(`voice flow step failed (interaction ${call.interactionId})`, error);
      const { routed, actions: hangups } = await this.flow.release(
        transaction,
        tenantId,
        call.interactionId,
        now,
        'STEP_FAILED',
      );
      Object.assign(
        call,
        await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId),
      );
      // #1365 off the bot first, so the caller waits in the queue and not on the bot's line
      call.actions = [...hangups, ...(routed ? [{ type: 'wait' as const, clips: [] }] : [])];
      await this.settle(
        transaction,
        tenantId,
        call,
        { kind: routed ? 'QUEUED' : 'FAILED', actions: [] },
        now,
      );
    }
  }

  /** Follows up on what the flow decided: offers the call it handed over, or ends the one it finished. */
  private async settle(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    outcome: VoiceFlowOutcome,
    now: Date,
  ) {
    this.act(call, ...outcome.actions);
    if (outcome.kind === 'ENDED') {
      // #1372 6b a flow that ends a call its queue lost ends it as that loss
      const lost = await transaction.interaction.findFirst({
        where: { tenantId, id: call.interactionId, state: 'ABANDONED' },
        select: { id: true },
      });
      const reason = lost ? 'QUEUE_WAIT_EXCEEDED' : 'FLOW_ENDED';
      await transaction.$executeRaw`UPDATE voice_managed_calls SET terminal_reason=${reason} WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid`;
      await this.intent(transaction, tenantId, call, null, 'call.hangup', reason);
      await this.log(transaction, tenantId, call.interactionId, 'interaction.managed_terminal', {
        reason,
      });
    } else if (outcome.kind === 'TRANSFERRED') {
      // #1372 6d the caller is with an outside number: nothing is hung up, the line ends with that call.
      // A call its queue lost before (6b) ends as that loss, like the work does.
      const lost = await transaction.interaction.findFirst({
        where: { tenantId, id: call.interactionId, state: 'ABANDONED' },
        select: { id: true },
      });
      const reason = lost ? 'QUEUE_WAIT_EXCEEDED' : 'TRANSFERRED_OUT';
      await transaction.$executeRaw`UPDATE voice_managed_calls SET terminal_reason=${reason} WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid`;
      await this.log(transaction, tenantId, call.interactionId, 'interaction.managed_terminal', {
        reason,
        transferred: true,
      });
    } else if (outcome.kind === 'FAILED')
      await this.terminal(transaction, tenantId, call, 'FLOW_FAILED', now);
    else if (outcome.kind === 'QUEUED') {
      Object.assign(
        call,
        await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId),
      );
      await this.advance(transaction, tenantId, call, now);
    }
  }

  /**
   * Performs the actions on the line. A prompt that cannot be played is reported back to the flow, which then
   * takes its fallback; a caller who is gone ends the call. Never throws: the call is already stored, and the
   * time limits of the flow and of the queue bound whatever was lost.
   */
  private async perform(line: ManagedVoiceFlowCall, first: VoiceFlowAction[]): Promise<void> {
    const port = this.flowPort;
    if (!port) return;
    const call: ManagedVoiceFlowCall = {
      tenantId: line.tenantId,
      telephonyNodeId: line.telephonyNodeId,
      callUuid: line.callUuid,
    };
    let actions = first;
    try {
      while (actions.length) {
        let unplayable: string | undefined;
        let unreached: string | undefined;
        let gone: string | undefined;
        let transferLeg: { legUuid: string; state: 'joined' | 'unjoined' | 'unplaced' } | undefined;
        for (const [index, action] of actions.entries()) {
          let result: 'DONE' | 'PLAYING' | 'UNPLAYABLE' | 'DIALING' | 'UNAVAILABLE' | 'GONE' =
            'DONE';
          if (action.type === 'answer')
            // a line that cannot be answered is ended instead of ringing until the flow's limit
            result = await port.answer(call).catch(() => 'GONE' as const);
          else if (action.type === 'prepare') port.prepare(call.tenantId, action.clips);
          else if (action.type === 'wait') {
            result = await port.wait(call, action.clips).catch((error: unknown) => {
              // nothing else would start it again, and the wait can be an hour
              this.silent.set(call.callUuid, call);
              throw error;
            });
          } else if (action.type === 'play') {
            result = await port.play(call, action).catch(() => 'UNPLAYABLE' as const);
            if (result === 'UNPLAYABLE') unplayable = action.token;
          } else if (action.type === 'bot.dial') {
            // #1365 a bot that cannot be called is a failure of the bot, not of the call
            result = port.dialBot
              ? await port.dialBot(call, action).catch(() => 'UNAVAILABLE' as const)
              : 'UNAVAILABLE';
            if (result === 'UNAVAILABLE') unreached = action.token;
          } else if (action.type === 'bot.bridge') {
            // a leg that cannot be joined ends; its end is reported and the bot takes failed
            if (!(await port.bridgeBot?.(call, action.legUuid).catch(() => false)))
              await port.hangupBot?.(call, action.legUuid).catch(() => undefined);
          } else if (action.type === 'bot.hangup') {
            await port.hangupBot?.(call, action.legUuid).catch(() => undefined);
          } else if (action.type === 'bot.check') {
            // a leg whose end was missed (a restart, a lost ESL connection) ends the bot's turn as a hang-up
            if (port.botAlive && !(await port.botAlive(call, action.legUuid).catch(() => true)))
              gone = action.legUuid;
          } else if (action.type === 'transfer.dial') {
            // #1372 6d a number that cannot be called fails the step as a leg that ended at once
            const dialed = port.dialTransfer
              ? await port.dialTransfer(call, action).catch(() => 'UNAVAILABLE' as const)
              : 'UNAVAILABLE';
            if (dialed === 'GONE') result = 'GONE';
            else if (dialed === 'UNAVAILABLE')
              transferLeg = { legUuid: action.legUuid, state: 'unplaced' };
          } else if (action.type === 'transfer.join') {
            // a leg that cannot be joined ends; its end is reported and the step takes failed. A join whose answer
            // was lost is not hung up: the step asks again when it is due (transfer.check)
            const joinedNow = port.joinTransfer
              ? await port.joinTransfer(call, action.legUuid).catch(() => undefined)
              : false;
            if (joinedNow) transferLeg = { legUuid: action.legUuid, state: 'joined' };
            else if (joinedNow === false)
              await port.hangupBot?.(call, action.legUuid).catch(() => undefined);
          } else if (action.type === 'transfer.check') {
            // a leg answered but its join was never confirmed: a caller already with it is not cut off
            const joinedNow = port.transferJoined
              ? await port.transferJoined(call, action.legUuid).catch(() => undefined)
              : false;
            if (joinedNow !== undefined)
              transferLeg = { legUuid: action.legUuid, state: joinedNow ? 'joined' : 'unjoined' };
          } else if (action.type === 'voicemail.record') {
            // #1372 6c a recording that cannot start ends the step by failed instead of a silent line
            const recorded = port.recordVoicemail
              ? await port.recordVoicemail(call, action).catch(() => undefined)
              : undefined;
            if (recorded === 'GONE') result = 'GONE';
            else if (!recorded) unplayable = action.token;
          } else if (action.type === 'voicemail.stop') {
            // the caller left: the recording ends with the call
            await port.stopVoicemail?.(call, action.voicemailId).catch(() => undefined);
          }
          // playing something else already replaces the current sound
          else if (!actions.slice(index + 1).some(({ type }) => type === 'play' || type === 'wait'))
            await port.stop(call);
          if (result === 'GONE') {
            await this.record({ ...call, type: 'call.hangup' });
            return;
          }
        }
        if (unreached !== undefined) {
          const token = unreached;
          actions = await this.flowTurn(call, (transaction, current, now) =>
            this.deliver(transaction, call.tenantId, current, now, {
              type: 'participant.error',
              token,
              error: 'UNAVAILABLE',
            }),
          );
          continue;
        }
        if (transferLeg !== undefined) {
          const leg = transferLeg;
          actions = await this.flowTurn(call, (transaction, current, now) =>
            this.deliver(transaction, call.tenantId, current, now, {
              type: 'transfer.leg',
              ...leg,
            }),
          );
          continue;
        }
        if (gone !== undefined) {
          const legUuid = gone;
          actions = await this.flowTurn(call, (transaction, current, now) =>
            this.deliver(transaction, call.tenantId, current, now, {
              type: 'bot.leg',
              legUuid,
              state: 'ended',
            }),
          );
          continue;
        }
        if (unplayable === FAREWELL_TOKEN)
          // the line stays open for the length of the message: let it ring instead of going silent
          await port.wait(call, []);
        if (unplayable === undefined || unplayable === FAREWELL_TOKEN) return;
        const token = unplayable;
        actions = await this.flowTurn(call, (transaction, current, now) =>
          this.deliver(transaction, call.tenantId, current, now, {
            type: 'playback.result',
            token,
            ok: false,
          }),
        );
      }
    } catch {
      // a lost action is bounded by the time limits; the port logs its own errors
    }
  }

  async tick(tenantId: string, telephonyNodeId: string): Promise<void> {
    const work = await this.transaction(tenantId, async (transaction) => {
      const calls = await transaction.$queryRaw<ManagedCall[]>`SELECT ${CALL_COLUMNS}
        FROM voice_managed_calls c JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
        LEFT JOIN queues q ON q.tenant_id=i.tenant_id AND q.id=i.queue_id
        WHERE c.tenant_id=${tenantId}::uuid AND i.state IN ('QUEUED','ASSIGNED')
          AND (c.telephony_node_id=${telephonyNodeId}
            -- the node of the call never came back: what its caller entered must not stay readable
            OR (c.flow_phase IN ('FLOW','QUEUED') AND c.preanswer_deadline<clock_timestamp()-${VOICE_FLOW_ORPHAN_SEC}*interval '1 second'))
        ORDER BY coalesce(q.priority,0) DESC,c.first_queue_entered_at,i.id FOR UPDATE OF i,c SKIP LOCKED`;
      for (const call of calls)
        await this.advance(transaction, tenantId, call, await this.now(transaction));
      await this.endLateConsults(transaction, tenantId, telephonyNodeId);
      return {
        acted: calls.filter((call) => call.actions?.length),
        due: this.flowPort ? await this.flow.due(transaction, tenantId, telephonyNodeId) : [],
      };
    });
    const silent = [...this.silent.values()].filter(
      (call) => call.tenantId === tenantId && call.telephonyNodeId === telephonyNodeId,
    );
    for (const call of silent) this.silent.delete(call.callUuid);
    await Promise.allSettled([
      ...silent.map((call) => this.inOrder(call, () => this.resumeLine(call))),
      ...work.acted.map((call) => {
        const line = { tenantId, telephonyNodeId, callUuid: call.callUuid };
        return this.inOrder(line, () => this.perform(line, call.actions!));
      }),
      ...work.due.map((callUuid) => {
        const line = { tenantId, telephonyNodeId, callUuid };
        return this.inOrder(line, async () =>
          this.perform(
            line,
            await this.flowTurn(line, (transaction, call, now) =>
              this.deliver(transaction, tenantId, call, now, { type: 'due' }),
            ),
          ),
        );
      }),
    ]);
  }

  async flushCommands(tenantId: string, telephonyNodeId: string): Promise<void> {
    const calls = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      (transaction) => transaction.$queryRaw<{ callUuid: string }[]>`
      SELECT c.call_uuid AS "callUuid" FROM voice_managed_calls c JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
      WHERE c.tenant_id=${tenantId}::uuid AND c.telephony_node_id=${telephonyNodeId} AND (i.state='ACTIVE' OR EXISTS(
        SELECT 1 FROM voice_managed_commands cmd WHERE cmd.tenant_id=c.tenant_id AND cmd.interaction_id=c.interaction_id AND cmd.status='PENDING'))
      GROUP BY c.call_uuid ORDER BY min(c.first_queue_entered_at),c.call_uuid`,
    );
    const listed = new Set(calls.map(({ callUuid }) => callUuid));
    for (const [callUuid, seen] of this.missing)
      if (
        seen.tenantId === tenantId &&
        seen.telephonyNodeId === telephonyNodeId &&
        !listed.has(callUuid)
      )
        this.missing.delete(callUuid);
    let next = 0;
    const pump = async () => {
      while (next < calls.length) {
        const call = calls[next++];
        if ((await this.reconcileActive(tenantId, telephonyNodeId, call.callUuid)) === 'WAIT')
          continue;
        await this.dispatch(tenantId, telephonyNodeId, call.callUuid);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, calls.length) }, pump));
  }

  /**
   * #1100 (ADR-039): the Agent hangs up from Softphone control. An ACTIVE managed call the Agent holds ends the same
   * way as an Agent BYE (`AGENT_HANGUP`, WRAPUP) and leaves `call.hangup` for the telephony node to dispatch.
   * `NOT_MANAGED` means the interaction is not a managed call, so the caller asks the device to hang up instead.
   * #1267: while the customer waits during a consult, the customer goes to the second Agent, or waits in the queue.
   */
  async requestAgentHangup(input: {
    tenantId: string;
    interactionId: string;
    agentId: string;
  }): Promise<'ENDED' | 'NOT_ACTIVE' | 'NOT_MANAGED'> {
    return this.transaction(input.tenantId, async (transaction) => {
      const [row] = await transaction.$queryRaw<{ callUuid: string; telephonyNodeId: string }[]>`
        SELECT call_uuid AS "callUuid",telephony_node_id AS "telephonyNodeId" FROM voice_managed_calls
        WHERE tenant_id=${input.tenantId}::uuid AND interaction_id=${input.interactionId}::uuid`;
      if (!row) return 'NOT_MANAGED';
      const call = await this.findCall(
        transaction,
        input.tenantId,
        row.callUuid,
        row.telephonyNodeId,
      );
      if (
        !call ||
        call.interactionId !== input.interactionId ||
        call.state !== 'ACTIVE' ||
        call.agentId !== input.agentId
      )
        return 'NOT_ACTIVE';
      const transfer = await this.openTransfer(transaction, input.tenantId, call.interactionId);
      // RETURNING: the customer may be on this Agent's leg already, and would go with it
      if (
        transfer?.kind === 'CONSULT' &&
        transfer.status !== 'REQUESTED' &&
        transfer.status !== 'RETURNING'
      ) {
        // the customer waits, so this only ends the part of this Agent
        await this.firstAgentLeft(
          transaction,
          input.tenantId,
          call,
          transfer,
          await this.now(transaction),
        );
        return 'ENDED';
      }
      // the Agent's leg is already being taken off the call; if that fails, the Agent has the call and the button back
      if (transfer) return 'NOT_ACTIVE';
      await this.hangup(
        transaction,
        {
          tenantId: input.tenantId,
          telephonyNodeId: row.telephonyNodeId,
          callUuid: row.callUuid,
          type: 'call.hangup',
        },
        call,
        await this.now(transaction),
      );
      const latest = await transaction.interaction.findFirstOrThrow({
        where: { tenantId: input.tenantId, id: input.interactionId },
        select: { state: true },
      });
      return latest.state === 'WRAPUP' ? 'ENDED' : 'NOT_ACTIVE';
    });
  }

  /**
   * Ends a talking call whose legs are gone although no event said so. 'WAIT' = the customer's leg is gone and its
   * event may still come: a command sent now would find that out too, and end the call without knowing who hung up.
   */
  private async reconcileActive(
    tenantId: string,
    nodeId: string,
    callUuid: string,
  ): Promise<'WAIT' | undefined> {
    if (!this.directPort.readback) return;
    const [snapshot] = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      (transaction) => transaction.$queryRaw<{ payload: ManagedVoiceDirectCommand }[]>`
      SELECT cmd.payload FROM voice_managed_calls c JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
      JOIN voice_managed_commands cmd ON cmd.tenant_id=c.tenant_id AND cmd.interaction_id=c.interaction_id AND cmd.offer_id=c.current_offer_id AND cmd.command_type IN ('call.bridge','callback.originate')
      WHERE c.tenant_id=${tenantId}::uuid AND c.telephony_node_id=${nodeId} AND c.call_uuid=${callUuid} AND i.state='ACTIVE' LIMIT 1`,
    );
    if (!snapshot) {
      this.missing.delete(callUuid);
      return;
    }
    let actual: { callerExists: boolean; blegExists: boolean };
    let secondLeg: ManagedVoiceDirectCommand | null;
    let secondExists = true;
    try {
      actual = await this.directPort.readback(snapshot.payload);
      secondLeg = await this.talkingLeg(tenantId, nodeId, callUuid);
      if (secondLeg) secondExists = (await this.directPort.readback(secondLeg)).blegExists;
    } catch {
      return;
    }
    // A callback's customer leg exists only once FreeSWITCH dials it after the Agent answers: only the Agent leg counts
    if (
      snapshot.payload.type === 'callback.originate'
        ? actual.blegExists
        : actual.callerExists && actual.blegExists && secondExists
    ) {
      this.missing.delete(callUuid);
      return;
    }
    const legs = [
      snapshot.payload.offerId,
      actual.callerExists,
      actual.blegExists,
      secondExists,
    ].join();
    // of a callback the customer's leg may not be there yet
    const wait =
      snapshot.payload.type !== 'callback.originate' && !actual.callerExists ? 'WAIT' : undefined;
    const seen = this.missing.get(callUuid);
    if (seen?.legs !== legs) {
      this.missing.set(callUuid, {
        tenantId,
        telephonyNodeId: nodeId,
        legs,
        since: performance.now(),
      });
      return wait;
    }
    if (performance.now() - seen.since < this.missingLegMs) return wait;
    this.missing.delete(callUuid);
    await this.transaction(tenantId, async (transaction) => {
      const call = await this.findCall(transaction, tenantId, callUuid, nodeId);
      if (!call || call.state !== 'ACTIVE' || call.currentOfferId !== snapshot.payload.offerId)
        return;
      // a transfer takes the Agent's leg off the call: the customer's leg alone is no reason to end it
      const transfer =
        actual.callerExists && (await this.openTransfer(transaction, tenantId, call.interactionId));
      if (transfer) {
        if (transfer.kind !== 'CONSULT') return;
        const now = await this.now(transaction);
        // the event of a leg that ended was lost, for example while Telephony restarted
        if (!actual.blegExists)
          await this.firstAgentLeft(transaction, tenantId, call, transfer, now);
        else if (transfer.id === secondLeg?.transferId && transfer.status === 'TALKING')
          await this.giveBack(transaction, tenantId, call, transfer, 'CONSULT_HANGUP');
        return;
      }
      if (actual.callerExists && actual.blegExists) return;
      await this.hangup(
        transaction,
        { tenantId, telephonyNodeId: nodeId, callUuid, type: 'call.hangup' },
        call,
        await this.now(transaction),
      );
    });
  }

  private async transaction<Result>(
    tenantId: string,
    work: (transaction: Prisma.TransactionClient) => Promise<Result>,
  ) {
    return withTenantDatabaseTransaction(this.database, tenantId, async (transaction) => {
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended('dc:v1:voice-config:'||${tenantId},0))`;
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('dc:v1:managed-runtime:'||${tenantId},0))`;
      await transaction.$executeRaw`SELECT set_config('app.voice_managed_runtime','1',true)`;
      return work(transaction);
    });
  }

  private async now(transaction: Prisma.TransactionClient): Promise<Date> {
    const [row] = await transaction.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    return row.now;
  }

  /** The last segment of the call: the one that has not ended, or the latest when all have (ADR-043). */
  private async findCall(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    callUuid: string,
    nodeId: string,
    lock = true,
  ): Promise<ManagedCall | null> {
    const [call] = await transaction.$queryRaw<ManagedCall[]>`SELECT ${CALL_COLUMNS}
      FROM voice_managed_calls c JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
      WHERE c.tenant_id=${tenantId}::uuid AND c.call_uuid=${callUuid} AND c.telephony_node_id=${nodeId}
      ORDER BY c.segment DESC LIMIT 1 ${lock ? Prisma.sql`FOR UPDATE OF i,c` : Prisma.empty}`;
    return call ?? null;
  }

  private async createCall(transaction: Prisma.TransactionClient, event: ManagedVoiceEvent) {
    if (!event.destination) return null;
    const [route] = await transaction.$queryRaw<
      { id: string; destinationId: string; flowId: string | null; maxWaitSec: number }[]
    >`SELECT q.id,p.max_total_preanswer_sec AS "maxWaitSec",d.id AS "destinationId",d.flow_id AS "flowId" FROM voice_destinations d
      JOIN queues q ON q.tenant_id=d.tenant_id AND q.id=d.queue_id
      JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
      WHERE d.tenant_id=${event.tenantId}::uuid AND d.destination=${event.destination} AND d.is_active
      AND d.entry_mode='DIRECT_QUEUE' AND ${MANAGED_QUEUE_READY}
      AND EXISTS(SELECT 1 FROM tenant_voice_provisioning_policies policy CROSS JOIN LATERAL jsonb_array_elements(policy.destination_pool) item
        WHERE policy.tenant_id=q.tenant_id AND item->>'destinationId'=d.id::text AND item->>'telephonyNodeId'=${event.telephonyNodeId})`;
    if (!route) return null;
    // #1327: no work is created for a blocked caller; the telephony node refuses a call nobody took
    if (await refuseBlockedCaller(transaction, event.tenantId, event.caller)) return null;
    let flowFailed = false;
    if (this.flowPort && route.flowId) {
      // whatever breaks while the flow starts, the caller still gets the queue of the number
      await transaction.$executeRaw`SAVEPOINT voice_flow_start`;
      try {
        const bound = await this.flow.bound(transaction, event.tenantId, route.flowId);
        if (bound) return await this.createFlowCall(transaction, event, route.destinationId, bound);
      } catch (error) {
        await transaction.$executeRaw`ROLLBACK TO SAVEPOINT voice_flow_start`;
        this.onFlowError(`voice flow ${route.flowId} could not start`, error);
        flowFailed = true;
      }
    }
    const interaction = await transaction.interaction.create({
      data: {
        tenantId: event.tenantId,
        queueId: route.id,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'QUEUED',
        externalId: event.callUuid,
        metadata: {
          vendor: 'freeswitch',
          telephonyNodeId: event.telephonyNodeId,
          caller: event.caller ?? '',
          destination: event.destination,
          ...(flowFailed ? { flow: { flowId: route.flowId, failed: 'START_FAILED' } } : {}),
        },
      },
    });
    await transaction.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,telephony_node_id,call_uuid,first_queue_entered_at,preanswer_deadline)
      SELECT ${event.tenantId}::uuid,${interaction.id}::uuid,${event.telephonyNodeId},${event.callUuid},entered,entered+${route.maxWaitSec}*interval '1 second' FROM (SELECT clock_timestamp() AS entered) stamp`;
    await this.log(transaction, event.tenantId, interaction.id, 'interaction.created', {
      channel: 'VOICE',
      state: 'QUEUED',
    });
    const call = await this.findCall(
      transaction,
      event.tenantId,
      event.callUuid,
      event.telephonyNodeId,
    );
    await this.enter(transaction, event.tenantId, call!);
    return call;
  }

  /**
   * AM2.3: a call that arrives outside the hours of its queue goes to the queue for closed hours, or ends. Calls
   * that already wait when the queue closes are still answered; a flow decides for its own calls (ADR-042).
   */
  private async enter(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
  ): Promise<void> {
    const now = await this.now(transaction);
    const queueId = call.queueId!;
    const hours = await this.hours(transaction, tenantId, queueId, now);
    if (hours.open) return;
    await this.log(transaction, tenantId, call.interactionId, 'interaction.queue_closed', {
      queueId,
    });
    if (
      hours.closedQueueId &&
      (await this.move(transaction, tenantId, call, hours.closedQueueId, now))
    )
      return;
    await this.terminal(transaction, tenantId, call, 'QUEUE_CLOSED', now);
    Object.assign(
      call,
      await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId),
    );
  }

  private async hours(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    queueId: string,
    now: Date,
  ): Promise<QueueHours> {
    const [row] = await transaction.$queryRaw<
      { businessHoursId: string | null; closedQueueId: string | null }[]
    >`SELECT business_hours_id AS "businessHoursId",closed_queue_id AS "closedQueueId"
      FROM voice_managed_queue_policies WHERE tenant_id=${tenantId}::uuid AND queue_id=${queueId}::uuid`;
    if (!row?.businessHoursId) return { open: true, closedQueueId: null };
    const id = row.businessHoursId.toLowerCase();
    const schedule = (await loadFlowBusinessHours(transaction, tenantId, [id]))[id];
    return { open: isOpen(schedule, now), closedQueueId: row.closedQueueId };
  }

  /** #1248: the call enters the flow of its number, answered and without a queue. */
  private async createFlowCall(
    transaction: Prisma.TransactionClient,
    event: ManagedVoiceEvent,
    destinationId: string,
    bound: BoundVoiceFlow,
  ) {
    const interaction = await transaction.interaction.create({
      data: {
        tenantId: event.tenantId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'QUEUED',
        externalId: event.callUuid,
        metadata: {
          vendor: 'freeswitch',
          // stamps the wrap-up policy of managed v1 queues, the only ones a flow can choose
          source: 'VOICE_FLOW',
          telephonyNodeId: event.telephonyNodeId,
          caller: event.caller ?? '',
          destination: event.destination!,
        },
      },
    });
    await transaction.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,telephony_node_id,call_uuid,first_queue_entered_at,preanswer_deadline,flow_phase)
      SELECT ${event.tenantId}::uuid,${interaction.id}::uuid,${event.telephonyNodeId},${event.callUuid},entered,entered+${VOICE_FLOW_MAX_SEC}*interval '1 second','FLOW' FROM (SELECT clock_timestamp() AS entered) stamp`;
    await this.log(transaction, event.tenantId, interaction.id, 'interaction.created', {
      channel: 'VOICE',
      state: 'QUEUED',
      flowId: bound.flowId,
    });
    const call = await this.findCall(
      transaction,
      event.tenantId,
      event.callUuid,
      event.telephonyNodeId,
    );
    const now = await this.now(transaction);
    const outcome = await this.flow.start(
      transaction,
      {
        tenantId: event.tenantId,
        interactionId: interaction.id,
        destinationId,
        caller: event.caller ?? '',
        destination: event.destination!,
        now,
      },
      bound,
    );
    await this.settle(transaction, event.tenantId, call!, outcome, now);
    // the flow may already have handed the call over and offered it
    const latest = await this.findCall(
      transaction,
      event.tenantId,
      event.callUuid,
      event.telephonyNodeId,
    );
    return { ...latest!, actions: call!.actions };
  }

  private async offer(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    offerId: string | null,
  ) {
    if (!offerId) return null;
    const [offer] = await transaction.$queryRaw<
      ManagedOffer[]
    >`SELECT id,interaction_id AS "interactionId",agent_id AS "agentId",agent_extension AS "agentExtension",bleg_uuid AS "blegUuid",expires_at AS "expiresAt",outcome
      FROM voice_managed_offers WHERE tenant_id=${tenantId}::uuid AND id=${offerId}::uuid`;
    return offer ?? null;
  }

  private async advance(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    now: Date,
  ) {
    if (call.state !== 'QUEUED' && call.state !== 'ASSIGNED') return;
    if (call.kind === 'CALLBACK') {
      // A callback belongs to the Agent who dialed it: it is never offered to someone else
      const offer = await this.offer(transaction, tenantId, call.currentOfferId);
      if (
        !offer ||
        offer.outcome !== 'PENDING' ||
        now >= offer.expiresAt ||
        now >= call.preanswerDeadline
      )
        await this.terminal(transaction, tenantId, call, 'CALLBACK_NOT_ANSWERED', now);
      return;
    }
    if (now >= call.preanswerDeadline) return this.limit(transaction, tenantId, call, now);
    if (call.flowPhase === 'FLOW') {
      if (this.flowPort) return;
      // flows were switched off while this call was in one
      // #1365 with flows off this node has no flow port to hang up a bot's leg: the bot is told (`end`) and the leg
      // ends on its own limit on answer (BOT_MAX_TALK_SEC in telephony); #1372 6d an outside leg stops ringing at
      // its ring time, or ends parked at TRANSFER_PARK_TIMEOUT_SEC once answered
      const { routed } = await this.flow.release(
        transaction,
        tenantId,
        call.interactionId,
        now,
        'FLOWS_OFF',
      );
      if (!routed) return this.terminal(transaction, tenantId, call, 'FLOW_FAILED', now);
      Object.assign(
        call,
        await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId),
      );
    }
    const current = await this.offer(transaction, tenantId, call.currentOfferId);
    if (current?.outcome === 'PENDING') {
      if (now < current.expiresAt) return;
      await this.timeOut(transaction, tenantId, call, current);
    }
    const distribution = await this.distribution(transaction, tenantId, call.queueId);
    // AM2.6: after a while a lower level of the required skills is enough, but never none
    const relaxed =
      distribution.skillRelaxAfterSec > 0 &&
      now.getTime() - call.firstQueueEnteredAt.getTime() >= distribution.skillRelaxAfterSec * 1000;
    const missesSkill = (lowerBy: number) =>
      Prisma.sql`EXISTS(SELECT 1 FROM queue_skills qs LEFT JOIN agent_skills a ON a.tenant_id=qs.tenant_id AND a.skill_id=qs.skill_id AND a.user_id=u.id
        WHERE qs.tenant_id=u.tenant_id AND qs.queue_id=q.id AND (a.user_id IS NULL OR a.level<GREATEST(1,qs.min_level-${lowerBy}::int)))`;
    const lowerLevel = relaxed ? missesSkill(0) : Prisma.sql`false`;
    const [agent] = await transaction.$queryRaw<
      { id: string; extension: string; lowerLevel: boolean }[]
    >`SELECT u.id,u.extension,${lowerLevel} AS "lowerLevel" FROM users u
      JOIN queues q ON q.tenant_id=u.tenant_id AND q.id=${call.queueId}::uuid AND q.team_id=u.team_id
      JOIN LATERAL(SELECT state FROM agent_state_logs s WHERE s.tenant_id=u.tenant_id AND s.user_id=u.id ORDER BY started_at DESC,id DESC LIMIT 1) latest ON true
      WHERE u.tenant_id=${tenantId}::uuid AND u.role='AGENT' AND u.is_active AND u.extension IS NOT NULL AND latest.state='AVAILABLE'
      AND NOT EXISTS(SELECT 1 FROM interactions i WHERE i.tenant_id=u.tenant_id AND i.agent_id=u.id AND i.state IN ('ASSIGNED','ACTIVE','WRAPUP'))
      AND NOT EXISTS(SELECT 1 FROM voice_managed_commands cmd JOIN voice_managed_offers old_offer ON old_offer.tenant_id=cmd.tenant_id AND old_offer.id=cmd.offer_id
        WHERE cmd.tenant_id=u.tenant_id AND old_offer.agent_id=u.id AND cmd.status='PENDING' AND cmd.command_type IN ('offer.cancel','call.hangup','leg.hangup'))
      AND NOT ${CONSULTED_AGENT}
      AND NOT ${PHONE_NOT_REGISTERED}
      AND NOT EXISTS(SELECT 1 FROM voice_managed_offers unreached WHERE unreached.tenant_id=u.tenant_id AND unreached.agent_id=u.id
        AND unreached.outcome='UNREACHED' AND unreached.assigned_at>clock_timestamp()-interval '1 minute'
        HAVING count(*)>=${UNREACHED_PER_MINUTE} OR max(unreached.assigned_at)>clock_timestamp()-${UNREACHED_REST_SECONDS}*interval '1 second')
      AND NOT EXISTS(SELECT 1 FROM voice_managed_offers o WHERE o.tenant_id=u.tenant_id AND o.interaction_id=${call.interactionId}::uuid AND o.agent_id=u.id AND o.outcome IN ('TIMED_OUT','CANCELLED')
        -- a backup queue may ask the Agents who missed the call in the first queue again
        AND (${!call.overflowed} OR o.assigned_at>=${call.firstQueueEnteredAt})
        -- a call from a flow may wait an hour, so an Agent who missed it is asked again later
        AND (${call.flowPhase !== 'QUEUED'} OR o.expires_at>clock_timestamp()-${VOICE_FLOW_REOFFER_SEC}*interval '1 second'))
      AND NOT EXISTS(SELECT 1 FROM voice_managed_offers missed WHERE missed.tenant_id=u.tenant_id AND missed.agent_id=u.id AND missed.outcome='TIMED_OUT'
        AND missed.expires_at>clock_timestamp()-${distribution.noAnswerRestSec}*interval '1 second')
      AND NOT ${missesSkill(relaxed ? distribution.skillRelaxBy : 0)}
      -- an Agent with every required level still comes first
      ORDER BY ${relaxed ? Prisma.sql`${lowerLevel},` : Prisma.empty}${AGENT_ORDER[distribution.routingStrategy]},u.id FOR UPDATE OF u SKIP LOCKED LIMIT 1`;
    if (!agent) return;
    const assignedAt = await this.now(transaction);
    if (assignedAt >= call.preanswerDeadline)
      return this.limit(transaction, tenantId, call, assignedAt);
    const offer: ManagedOffer = {
      id: randomUUID(),
      interactionId: call.interactionId,
      agentId: agent.id,
      agentExtension: agent.extension,
      blegUuid: randomUUID(),
      expiresAt: new Date(
        Math.min(
          assignedAt.getTime() + distribution.offerTimeoutSec * 1000,
          call.preanswerDeadline.getTime(),
        ),
      ),
      outcome: 'PENDING',
    };
    await transaction.$executeRaw`INSERT INTO voice_managed_offers(tenant_id,id,interaction_id,agent_id,agent_extension,bleg_uuid,assigned_at,expires_at,outcome)
      VALUES(${tenantId}::uuid,${offer.id}::uuid,${call.interactionId}::uuid,${agent.id}::uuid,${agent.extension},${offer.blegUuid}::uuid,${assignedAt},${offer.expiresAt},'PENDING')`;
    await transaction.$executeRaw`UPDATE voice_managed_calls SET current_offer_id=${offer.id}::uuid WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid`;
    await transaction.interaction.updateMany({
      where: { tenantId, id: call.interactionId, state: 'QUEUED' },
      data: { state: 'ASSIGNED', agentId: agent.id, assignedAt, offerExpiresAt: offer.expiresAt },
    });
    await transaction.agentStateLog.create({
      data: { tenantId, userId: agent.id, state: 'RESERVED', reason: call.interactionId },
    });
    await this.log(transaction, tenantId, call.interactionId, 'interaction.assigned', {
      agentId: agent.id,
      offerId: offer.id,
      expiresAt: offer.expiresAt.toISOString(),
      ...(agent.lowerLevel ? { skillsRelaxedBy: distribution.skillRelaxBy } : {}),
    });
    await this.intent(transaction, tenantId, call, offer, 'offer.create');
  }

  /** The Agent did not answer in time, or (`unreached`, the cause) the phone never rang: the call waits again. */
  private async timeOut(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    current: ManagedOffer,
    unreached?: string,
  ) {
    const outcome = unreached ? 'UNREACHED' : 'TIMED_OUT';
    await transaction.$executeRaw`UPDATE voice_managed_offers SET outcome=${outcome} WHERE tenant_id=${tenantId}::uuid AND id=${current.id}::uuid AND outcome='PENDING'`;
    await this.intent(
      transaction,
      tenantId,
      call,
      current,
      'offer.cancel',
      unreached ? 'PHONE_UNREACHED' : 'OFFER_TIMEOUT',
    );
    await transaction.interaction.updateMany({
      where: { tenantId, id: call.interactionId, state: 'ASSIGNED', agentId: current.agentId },
      data: { state: 'QUEUED', agentId: null, assignedAt: null, offerExpiresAt: null },
    });
    call.state = 'QUEUED';
    call.agentId = null;
    await this.log(
      transaction,
      tenantId,
      call.interactionId,
      unreached ? 'interaction.offer_unreached' : 'interaction.offer_timed_out',
      {
        offerId: current.id,
        agentId: current.agentId,
        ...(unreached ? { cause: unreached } : {}),
      },
    );
  }

  private async distribution(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    queueId: string | null,
  ): Promise<QueueDistribution> {
    const [row] = await transaction.$queryRaw<QueueDistribution[]>`
      SELECT p.offer_timeout_sec AS "offerTimeoutSec",p.no_answer_rest_sec AS "noAnswerRestSec",
        p.overflow_queue_id AS "overflowQueueId",q.routing_strategy AS "routingStrategy",
        p.skill_relax_after_sec AS "skillRelaxAfterSec",p.skill_relax_by AS "skillRelaxBy"
      FROM voice_managed_queue_policies p JOIN queues q ON q.tenant_id=p.tenant_id AND q.id=p.queue_id
      WHERE p.tenant_id=${tenantId}::uuid AND p.queue_id=${queueId}::uuid`;
    // a managed queue always has a policy; without one its calls still end at their deadline
    return (
      row ?? {
        offerTimeoutSec: 20,
        noAnswerRestSec: 0,
        overflowQueueId: null,
        routingStrategy: 'LONGEST_AVAILABLE_IDLE',
        skillRelaxAfterSec: 0,
        skillRelaxBy: 1,
      }
    );
  }

  /** The wait is over: the call moves once to the backup queue of its queue, or ends. */
  private async limit(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    now: Date,
  ): Promise<void> {
    if (await this.overflow(transaction, tenantId, call, now))
      return this.advance(transaction, tenantId, call, now);
    if (await this.backToFlow(transaction, tenantId, call, now)) return;
    await this.terminal(transaction, tenantId, call, this.limitReason(call), now);
  }

  /**
   * #1372 6b a flow that waits with its call (its queue step's `overflow` exit is connected) takes it back when the
   * wait runs out: the offer in progress is withdrawn and the flow goes on by `overflow`
   */
  private async backToFlow(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    now: Date,
  ): Promise<boolean> {
    // a call whose node is gone is ended: nobody would play the flow to it
    if (
      call.flowPhase !== 'QUEUED' ||
      !this.flowPort ||
      now.getTime() - call.preanswerDeadline.getTime() > VOICE_FLOW_ORPHAN_SEC * 1_000
    )
      return false;
    const token = await this.flow.queueWait(transaction, tenantId, call.interactionId, {
      resuming: true,
    });
    if (!token) return false;
    // the queue gave up, not the Agent who was rung: no missed offer (AM4); the Agent is let go on its confirm
    const current = await this.offer(transaction, tenantId, call.currentOfferId);
    if (current?.outcome === 'PENDING') {
      await transaction.$executeRaw`UPDATE voice_managed_offers SET outcome='CANCELLED' WHERE tenant_id=${tenantId}::uuid AND id=${current.id}::uuid AND outcome='PENDING'`;
      await this.intent(
        transaction,
        tenantId,
        call,
        current,
        'offer.cancel',
        'QUEUE_WAIT_EXCEEDED',
      );
    }
    await this.flow.backToFlow(transaction, tenantId, call.interactionId);
    Object.assign(
      call,
      await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId),
    );
    // the waiting sound stops; a sound the flow plays next replaces it anyway
    this.act(call, { type: 'stop' });
    await this.deliver(transaction, tenantId, call, now, { type: 'queue.overflow', token });
    return true;
  }

  private async overflow(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    now: Date,
  ): Promise<boolean> {
    // the flow of a call says what follows its wait (ADR-042)
    if (
      call.overflowed ||
      call.kind !== 'INBOUND' ||
      (call.flowPhase !== null && call.flowPhase !== 'TRANSFERRED') ||
      !call.queueId
    )
      return false;
    const { overflowQueueId } = await this.distribution(transaction, tenantId, call.queueId);
    if (overflowQueueId && (await this.move(transaction, tenantId, call, overflowQueueId, now)))
      return true;
    if (call.flowPhase !== 'TRANSFERRED') return false;
    // nobody took the transferred call: back to the queue it was transferred from
    const work = await transaction.interaction.findFirst({
      where: { tenantId, id: call.interactionId },
      select: { transferredFromInteractionId: true },
    });
    const before = await transaction.interaction.findFirst({
      where: { tenantId, id: work!.transferredFromInteractionId! },
      select: { queueId: true },
    });
    return before?.queueId && before.queueId !== call.queueId
      ? this.move(transaction, tenantId, call, before.queueId, now)
      : false;
  }

  /**
   * Moves a waiting call, once, to another queue that can take it now; its wait starts again there, also for the
   * service level of that queue (as at the hand-over of a flow).
   */
  private async move(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    toQueueId: string,
    now: Date,
  ): Promise<boolean> {
    const [backup] = await transaction.$queryRaw<{ maxWaitSec: number }[]>`
      SELECT p.max_total_preanswer_sec AS "maxWaitSec" FROM queues q
      JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
      WHERE q.tenant_id=${tenantId}::uuid AND q.id=${toQueueId}::uuid AND ${MANAGED_QUEUE_READY}`;
    if (!backup || !call.queueId) return false;
    if (!(await this.hours(transaction, tenantId, toQueueId, now)).open) return false;
    const current = await this.offer(transaction, tenantId, call.currentOfferId);
    if (current?.outcome === 'PENDING') await this.timeOut(transaction, tenantId, call, current);
    const fromQueueId = call.queueId;
    await transaction.interaction.updateMany({
      where: { tenantId, id: call.interactionId, state: 'QUEUED' },
      data: { queueId: toQueueId, queuedAt: now },
    });
    await transaction.$executeRaw`UPDATE voice_managed_calls SET overflow_from_queue_id=${fromQueueId}::uuid,
      first_queue_entered_at=stamp.entered,preanswer_deadline=stamp.entered+${backup.maxWaitSec}*interval '1 second'
      FROM (SELECT ${now}::timestamptz AS entered) stamp
      WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid AND overflow_from_queue_id IS NULL`;
    await this.log(transaction, tenantId, call.interactionId, 'interaction.overflowed', {
      fromQueueId,
      queueId: toQueueId,
    });
    Object.assign(
      call,
      await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId),
    );
    return true;
  }

  private limitReason(call: ManagedCall) {
    if (call.flowPhase === 'FLOW') return 'FLOW_TIME_LIMIT';
    return call.flowPhase === 'QUEUED' ? 'QUEUE_WAIT_EXCEEDED' : 'PREANSWER_DEADLINE_EXCEEDED';
  }

  private async answer(
    transaction: Prisma.TransactionClient,
    event: ManagedVoiceEvent,
    call: ManagedCall,
    now: Date,
  ) {
    const offer = await this.offer(transaction, event.tenantId, event.offerId ?? null);
    if (
      !offer ||
      offer.interactionId !== call.interactionId ||
      offer.agentId !== event.agentId ||
      offer.blegUuid !== event.blegUuid
    )
      return;
    if (
      offer.id !== call.currentOfferId ||
      (event.type === 'call.bridge' && call.state !== 'ACTIVE')
    ) {
      await this.intent(transaction, event.tenantId, call, offer, 'offer.cancel', 'LATE_ANSWER');
      return;
    }
    if (call.state === 'ACTIVE' && offer.outcome === 'ANSWERED') return;
    if (
      call.state !== 'ASSIGNED' ||
      offer.outcome !== 'PENDING' ||
      (!event.recovered && (now >= offer.expiresAt || now >= call.preanswerDeadline))
    ) {
      await this.intent(transaction, event.tenantId, call, offer, 'offer.cancel', 'LATE_ANSWER');
      await this.advance(transaction, event.tenantId, call, now);
      return;
    }
    const updated =
      await transaction.$executeRaw`UPDATE interactions SET state='ACTIVE',answered_at=clock_timestamp(),offer_expires_at=NULL
      WHERE tenant_id=${event.tenantId}::uuid AND id=${call.interactionId}::uuid AND state='ASSIGNED' AND agent_id=${offer.agentId}::uuid
      AND (${!!event.recovered} OR (clock_timestamp()<${offer.expiresAt} AND clock_timestamp()<${call.preanswerDeadline}))`;
    if (!updated)
      return this.advance(transaction, event.tenantId, call, await this.now(transaction));
    await transaction.$executeRaw`UPDATE voice_managed_offers SET outcome='ANSWERED' WHERE tenant_id=${event.tenantId}::uuid AND id=${offer.id}::uuid AND outcome='PENDING'`;
    // #1372 6b a flow that waited with the call is over once an Agent has it
    if (call.flowPhase === 'QUEUED')
      await this.flow.taken(transaction, event.tenantId, call.interactionId, now);
    await recordVoiceHandlingAttribution(transaction, {
      tenantId: event.tenantId,
      interactionId: call.interactionId,
      agentId: offer.agentId,
      sourceEventId: `offer:${offer.id}`,
    });
    await transaction.agentStateLog.create({
      data: {
        tenantId: event.tenantId,
        userId: offer.agentId,
        state: 'BUSY',
        reason: call.interactionId,
      },
    });
    await this.log(transaction, event.tenantId, call.interactionId, 'interaction.answered', {
      agentId: offer.agentId,
      offerId: offer.id,
    });
    // A callback is bridged by FreeSWITCH itself (`&bridge` of callback.originate) once the Agent answers
    if (call.kind !== 'CALLBACK')
      await this.intent(transaction, event.tenantId, call, offer, 'call.bridge');
  }

  private async hangup(
    transaction: Prisma.TransactionClient,
    event: ManagedVoiceEvent,
    call: ManagedCall,
    now: Date,
  ) {
    const current = await this.offer(transaction, event.tenantId, call.currentOfferId);
    if (event.offerId) {
      const previous = await this.offer(transaction, event.tenantId, event.offerId);
      if (!previous || previous.agentId !== event.agentId || previous.blegUuid !== event.blegUuid)
        return;
      if (
        previous.id !== call.currentOfferId ||
        previous.outcome === 'TIMED_OUT' ||
        previous.outcome === 'UNREACHED' ||
        previous.outcome === 'CANCELLED'
      )
        return;
      if (call.state === 'ASSIGNED') {
        if (call.kind === 'CALLBACK')
          return this.terminal(transaction, event.tenantId, call, 'CALLBACK_NOT_ANSWERED', now);
        if (event.unreached && previous.outcome === 'PENDING')
          await this.timeOut(transaction, event.tenantId, call, previous, event.unreached);
        await this.advance(transaction, event.tenantId, call, now);
        return;
      }
    }
    if (call.kind === 'CALLBACK' && call.state === 'ASSIGNED')
      return this.terminal(transaction, event.tenantId, call, 'CALLBACK_NOT_ANSWERED', now);
    if (call.state === 'QUEUED' || call.state === 'ASSIGNED')
      return this.terminal(transaction, event.tenantId, call, 'CALLER_CANCELLED', now);
    if (call.state !== 'ACTIVE' || !current) return;
    const transfer = await this.openTransfer(transaction, event.tenantId, call.interactionId);
    // the customer may be held already and then stays: only the pending transfer.hold can tell, and it decides
    if (transfer && event.offerId) {
      if (transfer.kind === 'CONSULT')
        await this.firstAgentLeft(transaction, event.tenantId, call, transfer, now);
      return;
    }
    // Without a known initiator keep the previous AGENT_HANGUP so older telephony nodes behave as before. A customer
    // who waits during a consult is with no Agent, so nobody else can have ended that leg
    const byCustomer = event.hangupInitiator === 'caller' || !!transfer?.customerHeldAt;
    const reason = byCustomer ? 'CALLER_HANGUP' : 'AGENT_HANGUP';
    if (!(await this.endWork(transaction, event.tenantId, call, current, reason, now))) return;
    await this.intent(transaction, event.tenantId, call, current, 'call.hangup', reason);
    if (!transfer) return;
    await this.setTransfer(transaction, event.tenantId, transfer.id, {
      // the customer's leg is gone, and with it the call
      status:
        event.hangupInitiator === 'agent' && !transfer.customerHeldAt
          ? 'AGENT_LEFT'
          : 'CUSTOMER_LEFT',
    });
    await this.dismissConsultant(transaction, event.tenantId, call, transfer);
  }

  /** The work of the Agent who holds the call is over: wrap-up, and what others read about the end. */
  private async endWork(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    current: ManagedOffer,
    reason: string,
    now: Date,
  ): Promise<boolean> {
    const changed = await transaction.interaction.updateMany({
      where: { tenantId, id: call.interactionId, state: 'ACTIVE' },
      data: { state: 'WRAPUP', endedAt: now },
    });
    if (!changed.count) return false;
    await transaction.$executeRaw`UPDATE voice_managed_offers SET outcome='ENDED' WHERE tenant_id=${tenantId}::uuid AND id=${current.id}::uuid`;
    await transaction.agentStateLog.create({
      data: { tenantId, userId: current.agentId, state: 'ACW', reason: call.interactionId },
    });
    await transaction.$executeRaw`UPDATE voice_managed_calls SET terminal_reason=${reason} WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid`;
    await this.log(transaction, tenantId, call.interactionId, 'interaction.managed_terminal', {
      reason,
    });
    const [queue] = await transaction.$queryRaw<{ transcribe: boolean }[]>`
      SELECT q.recording_enabled AND q.transcription_mode='AUTOMATIC' AS transcribe
      FROM interactions i JOIN queues q ON q.tenant_id=i.tenant_id AND q.id=i.queue_id
      WHERE i.tenant_id=${tenantId}::uuid AND i.id=${call.interactionId}::uuid`;
    await this.log(transaction, tenantId, call.interactionId, 'interaction.ended', {
      agentId: current.agentId,
      // AM2.4: what the queue said when the call ended; the QM worker looks for it (managed calls send no Kafka event)
      ...(queue?.transcribe ? { transcription: 'AUTOMATIC' } : {}),
    });
    return true;
  }

  private async openTransfer(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    interactionId: string,
  ) {
    return transaction.voiceTransfer.findFirst({
      where: { tenantId, fromInteractionId: interactionId, endedAt: null },
    });
  }

  /**
   * #1267 (ADR-043): the Agent sends the call they hold to another queue. Stores the request and the command that
   * holds the customer; the call is handed on only once FreeSWITCH confirmed that (`settleHold`).
   */
  async requestQueueTransfer(
    input: ManagedVoiceTransferRequest,
  ): Promise<ManagedVoiceTransferAnswer> {
    const { tenantId, transferId, interactionId, agentId, targetQueueId } = input;
    return this.transaction(tenantId, async (transaction) => {
      const known = await transaction.voiceTransfer.findUnique({
        where: { tenantId_id: { tenantId, id: transferId } },
      });
      if (known)
        return known.fromInteractionId === interactionId &&
          known.requestedByAgentId === agentId &&
          known.targetQueueId === targetQueueId
          ? transferAnswer(known)
          : { refused: 'ID_IN_USE' };
      const held = await this.transferable(transaction, input);
      if ('refused' in held) return held;
      const { call, offer } = held;
      const [target] = await this.transferQueues(transaction, input, call.queueId, targetQueueId);
      if (!target) return { refused: 'TARGET_UNKNOWN' };
      const ready = target.state === 'FREE' || target.state === 'BUSY';
      const transfer = await transaction.voiceTransfer.create({
        data: {
          tenantId,
          id: transferId,
          fromInteractionId: interactionId,
          kind: 'QUEUE',
          requestedByAgentId: agentId,
          targetQueueId: target.queueId,
          // personal data: kept only while somebody can still get it
          ...(ready
            ? { note: input.note?.trim() || null }
            : { status: 'FAILED', reason: 'TARGET_NOT_READY' }),
        },
      });
      if (ready)
        await this.intent(transaction, tenantId, call, offer, 'transfer.hold', undefined, {
          transferId,
        });
      return transferAnswer(transfer);
    });
  }

  /** The queues the Agent can send the call in hand to. A read: it does not wait for the calls of the tenant. */
  async transferTargets(
    input: Pick<ManagedVoiceTransferRequest, 'tenantId' | 'interactionId' | 'agentId'>,
  ): Promise<{ refused: ManagedVoiceTransferRefusal } | { queues: ManagedVoiceTransferTarget[] }> {
    return withTenantDatabaseTransaction(this.database, input.tenantId, async (transaction) => {
      const held = await this.transferable(transaction, input, false);
      if ('refused' in held) return held;
      return { queues: await this.transferQueues(transaction, input, held.call.queueId) };
    });
  }

  /** The call the Agent talks on now, or why it cannot be transferred. */
  private async transferable(
    transaction: Prisma.TransactionClient,
    input: Pick<ManagedVoiceTransferRequest, 'tenantId' | 'interactionId' | 'agentId'>,
    lock = true,
  ): Promise<
    { refused: ManagedVoiceTransferRefusal } | { call: ManagedCall; offer: ManagedOffer }
  > {
    const { tenantId, interactionId, agentId } = input;
    const work = await transaction.voiceManagedCall.findUnique({
      where: { tenantId_interactionId: { tenantId, interactionId } },
      select: { callUuid: true, telephonyNodeId: true },
    });
    const call =
      work &&
      (await this.findCall(transaction, tenantId, work.callUuid, work.telephonyNodeId, lock));
    const offer = call && (await this.offer(transaction, tenantId, call.currentOfferId));
    if (
      !call ||
      !offer ||
      call.interactionId !== interactionId ||
      call.state !== 'ACTIVE' ||
      call.agentId !== agentId
    )
      return { refused: 'NOT_ACTIVE' };
    if (call.kind !== 'INBOUND') return { refused: 'NOT_SUPPORTED' };
    // a bridge that is still to be sent again would put a held customer back with the Agent
    const bridge = await transaction.voiceManagedCommand.findFirst({
      where: { tenantId, interactionId, offerId: offer.id, commandType: 'call.bridge' },
      select: { status: true },
    });
    if (bridge?.status !== 'CONFIRMED') return { refused: 'NOT_ACTIVE' };
    if (await this.openTransfer(transaction, tenantId, interactionId))
      return { refused: 'TRANSFER_OPEN' };
    return { call, offer };
  }

  /**
   * The managed voice queues that the queue of the call sends calls to (T6), by name; never that queue itself. A queue takes the call while it is open and
   * someone other than the Agent who asks is at work there with the skills it requires.
   */
  private async transferQueues(
    transaction: Prisma.TransactionClient,
    { tenantId, agentId }: { tenantId: string; agentId: string },
    callQueueId: string | null,
    onlyQueueId?: string,
  ): Promise<ManagedVoiceTransferTarget[]> {
    const rows = await transaction.$queryRaw<
      {
        queueId: string;
        name: string;
        ready: boolean;
        atWork: number;
        free: number;
        hoursId: string | null;
      }[]
    >`
      SELECT q.id AS "queueId",q.name,p.business_hours_id AS "hoursId",COALESCE(${MANAGED_QUEUE_READY},false) AS ready,
        count(agent.state)::int AS "atWork",count(agent.state) FILTER(WHERE agent.state='AVAILABLE')::int AS free
      FROM queues q
      JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
      LEFT JOIN LATERAL(SELECT latest.state FROM users u
        JOIN LATERAL(SELECT state FROM agent_state_logs s WHERE s.tenant_id=u.tenant_id AND s.user_id=u.id
          ORDER BY started_at DESC,id DESC LIMIT 1) latest ON true
        WHERE u.tenant_id=q.tenant_id AND u.team_id=q.team_id AND u.role='AGENT' AND u.is_active
          AND u.extension IS NOT NULL AND u.id<>${agentId}::uuid AND latest.state<>'OFFLINE'
          AND NOT EXISTS(SELECT 1 FROM queue_skills qs
            LEFT JOIN agent_skills a ON a.tenant_id=qs.tenant_id AND a.skill_id=qs.skill_id AND a.user_id=u.id
            WHERE qs.tenant_id=q.tenant_id AND qs.queue_id=q.id AND (a.user_id IS NULL OR a.level<
              GREATEST(1,qs.min_level-CASE WHEN p.skill_relax_after_sec>0 THEN p.skill_relax_by ELSE 0 END)))) agent ON true
      WHERE q.tenant_id=${tenantId}::uuid AND 'VOICE'=ANY(q.channels) AND q.id IS DISTINCT FROM ${callQueueId}::uuid
        AND NOT EXISTS(SELECT 1 FROM voice_managed_queue_policies own WHERE own.tenant_id=q.tenant_id AND own.queue_id=${callQueueId}::uuid
          AND NOT (own.transfer_queues='ALL' OR own.transfer_queues='LISTED' AND COALESCE(q.id=ANY(own.transfer_queue_ids),false)))
        AND (${onlyQueueId ?? null}::uuid IS NULL OR q.id=${onlyQueueId ?? null}::uuid)
      GROUP BY q.tenant_id,q.id,p.tenant_id,p.queue_id
      ORDER BY q.name,q.id`;
    const now = await this.now(transaction);
    const schedules = await loadFlowBusinessHours(transaction, tenantId, [
      ...new Set(rows.flatMap((row) => row.hoursId?.toLowerCase() ?? [])),
    ]);
    return rows.map(({ queueId, name, ready, atWork, free, hoursId }) => {
      let state: ManagedVoiceTransferTarget['state'] = free ? 'FREE' : 'BUSY';
      if (!ready) state = 'OFF';
      else if (!isOpen(hoursId ? schedules[hoursId.toLowerCase()] : undefined, now))
        state = 'CLOSED';
      else if (!atWork) state = 'UNSTAFFED';
      return { queueId, name, state };
    });
  }

  /**
   * Takes over what FreeSWITCH said about the customer: one transaction with the end of the command. UNKNOWN: it could
   * not be told for too long, so the customer goes back to the Agent instead of waiting with nobody.
   */
  private async settleHold(
    command: ManagedVoiceDirectCommand,
    customer: ManagedVoiceHeldCustomer | 'UNKNOWN',
  ): Promise<void> {
    const { tenantId } = command;
    await this.transaction(tenantId, async (transaction) => {
      const known = customer !== 'UNKNOWN';
      const settled = await this.settled(transaction, command, known, 'REQUESTED');
      if (!settled) return;
      const { transfer, call, now } = settled;
      if (customer === 'HELD' && transfer.kind === 'CONSULT')
        await this.ring(transaction, tenantId, call, transfer, now);
      else if (customer === 'HELD')
        await this.handOn(transaction, tenantId, call, transfer, transfer.targetQueueId!, now);
      else if (customer !== 'GONE') {
        await this.setTransfer(transaction, tenantId, transfer.id, {
          status: 'FAILED',
          reason: 'HOLD_FAILED',
        });
        // the bridge with the Agent is made again if it is gone, and no transfer is accepted until it is confirmed
        if (!known)
          await transaction.$executeRaw`UPDATE voice_managed_commands SET status='PENDING',confirmed_at=NULL
            WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid AND offer_id=${command.offerId}::uuid
              AND command_type='call.bridge' AND status='CONFIRMED'`;
        await this.dismissConsultant(transaction, tenantId, call, transfer);
      } else await this.customerLeft(transaction, command, call, now);
    });
  }

  /**
   * Stores that a command of a transfer is over. Returns the call it was for, unless somebody left while the command
   * was under way: then its answer changes nothing.
   */
  private async settled(
    transaction: Prisma.TransactionClient,
    command: ManagedVoiceDirectCommand,
    known: boolean,
    status: 'REQUESTED' | 'COMPLETING' | 'RETURNING',
  ) {
    const { tenantId } = command;
    const stored =
      await transaction.$executeRaw`UPDATE voice_managed_commands SET attempts=attempts+1,status=${known ? 'CONFIRMED' : 'OBSOLETE'},
      confirmed_at=CASE WHEN ${known} THEN clock_timestamp() ELSE NULL END,last_error=${known ? null : 'DIRECT_PORT_UNCONFIRMED'}
      WHERE tenant_id=${tenantId}::uuid AND id=${command.commandId}::uuid AND status='PENDING'`;
    if (!stored) return null;
    const transfer = await transaction.voiceTransfer.findUnique({
      where: { tenantId_id: { tenantId, id: command.transferId! } },
    });
    const call = await this.findCall(
      transaction,
      tenantId,
      command.callUuid,
      command.telephonyNodeId,
    );
    if (
      transfer?.status !== status ||
      call?.interactionId !== transfer.fromInteractionId ||
      call.state !== 'ACTIVE'
    )
      return null;
    return { transfer, call, now: await this.now(transaction) };
  }

  private async customerLeft(
    transaction: Prisma.TransactionClient,
    { tenantId, telephonyNodeId, callUuid }: ManagedVoiceDirectCommand,
    call: ManagedCall,
    now: Date,
  ) {
    const event = { tenantId, telephonyNodeId, callUuid, type: 'call.hangup' as const };
    await this.hangup(transaction, event, call, now);
  }

  /** Takes over with whom the customer talks now. UNKNOWN: it could not be told for too long, as for a hold. */
  private async settleBridge(
    command: ManagedVoiceDirectCommand,
    customer: ManagedVoiceHeldCustomer | 'UNKNOWN',
  ): Promise<void> {
    const { tenantId } = command;
    await this.transaction(tenantId, async (transaction) => {
      const settled = await this.settled(
        transaction,
        command,
        customer !== 'UNKNOWN',
        command.back ? 'RETURNING' : 'COMPLETING',
      );
      if (!settled) return;
      const { transfer, call, now } = settled;
      if (customer === 'GONE') await this.customerLeft(transaction, command, call, now);
      else if (customer !== 'WITH_AGENT') {
        // whoever was to have the customer is not there. Last resort: the queue of the call, even if it has closed
        if (command.back) await this.waitAgain(transaction, tenantId, call, transfer, now);
        else await this.giveBack(transaction, tenantId, call, transfer, 'BRIDGE_FAILED');
      } else if (command.back)
        await this.setTransfer(transaction, tenantId, transfer.id, { status: 'RETURNED' });
      else await this.takeOver(transaction, tenantId, call, transfer, now);
    });
  }

  private async setTransfer(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    id: string,
    data: Prisma.VoiceTransferUncheckedUpdateInput,
  ) {
    const where = { tenantId_id: { tenantId, id } };
    const transfer = await transaction.voiceTransfer.update({ where, data });
    // the note is for whoever gets the work: without new work nobody does. The database takes the erasure only by itself
    if (transfer.endedAt && !transfer.newInteractionId && transfer.note !== null)
      return transaction.voiceTransfer.update({ where, data: { note: null } });
    return transfer;
  }

  private async holdExpired(
    transaction: Prisma.TransactionClient,
    command: ManagedVoiceDirectCommand,
  ): Promise<boolean> {
    if (command.type !== 'transfer.hold' && command.type !== 'transfer.bridge') return false;
    const [row] = await transaction.$queryRaw<{ expired: boolean }[]>`
      SELECT created_at<clock_timestamp()-${HOLD_LIMIT_SECONDS}::int*interval '1 second' AS expired
      FROM voice_managed_commands WHERE tenant_id=${command.tenantId}::uuid AND id=${command.commandId}::uuid`;
    return row?.expired === true;
  }

  /** Ends the work of the Agent and creates the next segment, which waits in the queue. */
  private async handOn(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    queueId: string,
    now: Date,
  ) {
    if (!(await this.nextSegment(transaction, tenantId, call, transfer, queueId, now))) return;
    const waiting = await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId);
    await this.advance(transaction, tenantId, waiting!, now);
  }

  /** With `taken`, the second Agent has the customer already and the new work starts as theirs. */
  private async nextSegment(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    queueId: string,
    now: Date,
    taken?: ManagedOffer,
  ): Promise<string | null> {
    const offer = await this.offer(transaction, tenantId, call.currentOfferId);
    if (!offer || !(await this.endWork(transaction, tenantId, call, offer, 'TRANSFERRED', now)))
      return null;
    const before = await transaction.interaction.findFirstOrThrow({
      where: { tenantId, id: call.interactionId },
      select: { contactId: true, metadata: true },
    });
    const about = (before.metadata ?? {}) as Prisma.JsonObject;
    const next = await transaction.interaction.create({
      data: {
        tenantId,
        queueId,
        channel: 'VOICE',
        direction: 'INBOUND',
        ...(taken
          ? { state: 'ACTIVE', agentId: taken.agentId, assignedAt: now, answeredAt: now }
          : { state: 'QUEUED' }),
        queuedAt: now,
        contactId: before.contactId,
        transferredFromInteractionId: call.interactionId,
        // where the call is and who calls; what a flow or an earlier queue noted stays with the earlier work
        metadata: {
          vendor: 'freeswitch',
          telephonyNodeId: call.telephonyNodeId,
          caller: about.caller ?? '',
          destination: about.destination ?? '',
        },
      },
      select: { id: true },
    });
    const created =
      await transaction.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,telephony_node_id,call_uuid,
        first_queue_entered_at,preanswer_deadline,segment,flow_phase)
      SELECT ${tenantId}::uuid,${next.id}::uuid,${call.telephonyNodeId},${call.callUuid},stamp.entered,
        stamp.entered+p.max_total_preanswer_sec*interval '1 second',${call.segment + 1}::int,'TRANSFERRED'
      FROM voice_managed_queue_policies p,(SELECT ${now}::timestamptz AS entered) stamp
      WHERE p.tenant_id=${tenantId}::uuid AND p.queue_id=${queueId}::uuid`;
    if (created !== 1) throw new Error('MANAGED_VOICE_TRANSFER_TARGET_WITHOUT_POLICY');
    await this.setTransfer(transaction, tenantId, transfer.id, {
      // a customer in the queue of the call again was not transferred: the Agent left
      status: transfer.kind === 'CONSULT' && !taken ? 'AGENT_LEFT' : 'COMPLETED',
      customerHeldAt: transfer.customerHeldAt ?? now,
      newInteractionId: next.id,
    });
    await this.log(transaction, tenantId, call.interactionId, 'interaction.transferred', {
      transferId: transfer.id,
      toInteractionId: next.id,
      queueId,
    });
    await this.log(transaction, tenantId, next.id, 'interaction.created', {
      channel: 'VOICE',
      state: taken ? 'ACTIVE' : 'QUEUED',
      fromInteractionId: call.interactionId,
    });
    // only the Agent's leg: the customer is on the same call
    await this.intent(transaction, tenantId, call, offer, 'leg.hangup', undefined, {
      transferId: transfer.id,
      ...(transfer.kind === 'CONSULT' ? { consult: true as const } : {}),
    });
    return next.id;
  }

  // ── #1267: talking to a second Agent before the transfer ──

  /**
   * #1267 (ADR-043): the Agent holds the customer to talk to another Agent first. Reserves that Agent, who has no work
   * of this call until the transfer completes. The id of the request also names the leg of the second Agent and later
   * their offer, so the events of that leg need no new meaning when the customer is handed over.
   */
  async requestConsult(input: ManagedVoiceConsultRequest): Promise<ManagedVoiceTransferAnswer> {
    const { tenantId, transferId, interactionId, agentId, targetAgentId } = input;
    return this.transaction(tenantId, async (transaction) => {
      const known = await transaction.voiceTransfer.findUnique({
        where: { tenantId_id: { tenantId, id: transferId } },
      });
      if (known)
        return known.fromInteractionId === interactionId &&
          known.requestedByAgentId === agentId &&
          known.targetAgentId === targetAgentId
          ? transferAnswer(known)
          : { refused: 'ID_IN_USE' };
      if (await this.offer(transaction, tenantId, transferId)) return { refused: 'ID_IN_USE' };
      const held = await this.transferable(transaction, input);
      if ('refused' in held) return held;
      await transaction.$queryRaw`SELECT id FROM users WHERE tenant_id=${tenantId}::uuid AND id=${targetAgentId}::uuid FOR UPDATE`;
      const [target] = await this.consultAgents(transaction, input, held.call.queueId, {
        onlyAgentId: targetAgentId,
      });
      if (!target) return { refused: 'TARGET_UNKNOWN' };
      const ready = target.state === 'FREE';
      const transfer = await transaction.voiceTransfer.create({
        data: {
          tenantId,
          id: transferId,
          fromInteractionId: interactionId,
          kind: 'CONSULT',
          requestedByAgentId: agentId,
          targetAgentId,
          ...(ready
            ? { note: input.note?.trim() || null }
            : { status: 'FAILED', reason: 'TARGET_NOT_READY' }),
        },
      });
      if (ready) {
        await transaction.agentStateLog.create({
          data: { tenantId, userId: targetAgentId, state: 'RESERVED', reason: transferId },
        });
        await this.intent(
          transaction,
          tenantId,
          held.call,
          held.offer,
          'transfer.hold',
          undefined,
          { transferId, consult: true },
        );
      }
      return transferAnswer(transfer);
    });
  }

  /** The other Agents the queue of the call lets ask, those who can take a call first. A read, as `transferTargets`. */
  async consultTargets(
    input: Pick<ManagedVoiceConsultRequest, 'tenantId' | 'interactionId' | 'agentId'> & {
      search?: string;
    },
  ): Promise<{ refused: ManagedVoiceTransferRefusal } | { agents: ManagedVoiceConsultTarget[] }> {
    return withTenantDatabaseTransaction(this.database, input.tenantId, async (transaction) => {
      const held = await this.transferable(transaction, input, false);
      if ('refused' in held) return held;
      return {
        agents: await this.consultAgents(transaction, input, held.call.queueId, {
          ...(input.search ? { search: input.search } : {}),
        }),
      };
    });
  }

  private async consultAgents(
    transaction: Prisma.TransactionClient,
    { tenantId, agentId }: { tenantId: string; agentId: string },
    callQueueId: string | null,
    { onlyAgentId, search }: { onlyAgentId?: string; search?: string },
  ): Promise<ManagedVoiceConsultTarget[]> {
    return transaction.$queryRaw<ManagedVoiceConsultTarget[]>`
      SELECT * FROM (SELECT u.id AS "agentId",u.display_name AS name,t.name AS "teamName",CASE
          WHEN latest.state IS NULL OR latest.state='OFFLINE' THEN 'OFFLINE'
          WHEN latest.state='BREAK' THEN 'AWAY'
          WHEN latest.state='AVAILABLE'
            AND NOT EXISTS(SELECT 1 FROM interactions i WHERE i.tenant_id=u.tenant_id AND i.agent_id=u.id AND i.state IN ('ASSIGNED','ACTIVE','WRAPUP'))
            AND NOT EXISTS(SELECT 1 FROM voice_managed_commands cmd JOIN voice_managed_offers o ON o.tenant_id=cmd.tenant_id AND o.id=cmd.offer_id
              WHERE cmd.tenant_id=u.tenant_id AND o.agent_id=u.id AND cmd.status='PENDING' AND cmd.command_type IN ('offer.cancel','call.hangup','leg.hangup'))
            AND NOT ${CONSULTED_AGENT}
          THEN 'FREE' ELSE 'BUSY' END AS state
        FROM users u LEFT JOIN teams t ON t.tenant_id=u.tenant_id AND t.id=u.team_id
        LEFT JOIN LATERAL(SELECT state::text AS state FROM agent_state_logs s WHERE s.tenant_id=u.tenant_id AND s.user_id=u.id
          ORDER BY started_at DESC,id DESC LIMIT 1) latest ON true
        WHERE u.tenant_id=${tenantId}::uuid AND u.role='AGENT' AND u.is_active AND u.extension IS NOT NULL AND u.id<>${agentId}::uuid
          AND NOT EXISTS(SELECT 1 FROM voice_managed_queue_policies own WHERE own.tenant_id=u.tenant_id AND own.queue_id=${callQueueId}::uuid
            AND NOT (own.transfer_agents='ALL' OR own.transfer_agents='LISTED' AND COALESCE(u.team_id=ANY(own.transfer_team_ids),false)))
          AND (${onlyAgentId ?? null}::uuid IS NULL OR u.id=${onlyAgentId ?? null}::uuid)
          AND (${search ?? null}::text IS NULL OR strpos(lower(u.display_name),lower(${search ?? null}))>0
            OR strpos(lower(t.name),lower(${search ?? null}))>0)) agents
      ORDER BY array_position(ARRAY['FREE','BUSY','AWAY','OFFLINE'],state),name,"agentId" LIMIT 50`;
  }

  /** What one of the two Agents wants. A request that is past that step answers with where it stands. */
  async consultAction(input: {
    tenantId: string;
    transferId: string;
    agentId: string;
    action: ManagedVoiceConsultAction;
  }): Promise<ManagedVoiceTransferAnswer> {
    const { tenantId, transferId, agentId, action } = input;
    return this.transaction(tenantId, async (transaction) => {
      const read = () =>
        transaction.voiceTransfer.findFirst({
          where: {
            tenantId,
            id: transferId,
            kind: 'CONSULT',
            ...(action === 'LEAVE' ? { targetAgentId: agentId } : { requestedByAgentId: agentId }),
          },
        });
      const transfer = await read();
      if (!transfer) return { refused: 'TARGET_UNKNOWN' };
      const work = await transaction.voiceManagedCall.findUniqueOrThrow({
        where: { tenantId_interactionId: { tenantId, interactionId: transfer.fromInteractionId } },
        select: { callUuid: true, telephonyNodeId: true },
      });
      const call = await this.findCall(transaction, tenantId, work.callUuid, work.telephonyNodeId);
      const talking = transfer.status === 'TALKING';
      if (
        call?.interactionId === transfer.fromInteractionId &&
        (talking || transfer.status === 'RINGING')
      ) {
        if (action === 'COMPLETE') {
          if (talking) await this.handOver(transaction, tenantId, call, transfer);
        } else {
          const left = talking ? 'CONSULT_HANGUP' : 'NO_ANSWER';
          const reason = action === 'RETURN' ? 'AGENT_CANCELLED' : left;
          await this.giveBack(transaction, tenantId, call, transfer, reason);
        }
      }
      return transferAnswer((await read())!);
    });
  }

  /** The leg of the second Agent as their offer would be */
  private consultLeg(transfer: CallTransfer): ManagedOffer {
    return {
      id: transfer.id,
      interactionId: transfer.fromInteractionId,
      agentId: transfer.targetAgentId!,
      agentExtension: transfer.consultExtension!,
      blegUuid: transfer.consultLegUuid!,
      expiresAt: transfer.consultExpiresAt!,
      outcome: 'PENDING',
    };
  }

  /** The customer is held: the phone of the second Agent rings. */
  private async ring(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    now: Date,
  ) {
    const first = await this.offer(transaction, tenantId, call.currentOfferId);
    const second = await transaction.user.findFirstOrThrow({
      where: { tenantId, id: transfer.targetAgentId! },
      select: { extension: true },
    });
    const ringing = await this.setTransfer(transaction, tenantId, transfer.id, {
      status: 'RINGING',
      customerHeldAt: now,
      consultExtension: second.extension,
      consultLegUuid: randomUUID(),
      consultExpiresAt: new Date(now.getTime() + CONSULT_RING_SECONDS * 1000),
    });
    await this.intent(
      transaction,
      tenantId,
      call,
      this.consultLeg(ringing),
      'consult.create',
      undefined,
      {
        transferId: transfer.id,
        firstLegUuid: first!.blegUuid,
        // the phone shows the colleague, not the customer
        caller: first!.agentExtension,
      },
    );
  }

  /** The open request whose second Agent the event is about, if it is about one. */
  private async consultOf(
    transaction: Prisma.TransactionClient,
    event: ManagedVoiceEvent,
    call: ManagedCall,
  ): Promise<CallTransfer | null> {
    if (!event.offerId || !event.agentId || !event.blegUuid) return null;
    return transaction.voiceTransfer.findFirst({
      where: {
        tenantId: event.tenantId,
        id: event.offerId,
        fromInteractionId: call.interactionId,
        targetAgentId: event.agentId,
        consultLegUuid: event.blegUuid,
        endedAt: null,
      },
    });
  }

  private async consultEvent(
    transaction: Prisma.TransactionClient,
    event: ManagedVoiceEvent,
    call: ManagedCall,
    transfer: CallTransfer,
    now: Date,
  ) {
    const { tenantId } = event;
    const ringing = transfer.status === 'RINGING';
    if (
      event.type === 'call.answered' &&
      ringing &&
      (event.recovered || now < transfer.consultExpiresAt!)
    ) {
      const first = await this.offer(transaction, tenantId, call.currentOfferId);
      await this.setTransfer(transaction, tenantId, transfer.id, { status: 'TALKING' });
      await transaction.agentStateLog.create({
        data: { tenantId, userId: transfer.targetAgentId!, state: 'BUSY', reason: transfer.id },
      });
      await this.intent(
        transaction,
        tenantId,
        call,
        this.consultLeg(transfer),
        'consult.bridge',
        undefined,
        { transferId: transfer.id, firstLegUuid: first!.blegUuid },
      );
    } else if (ringing && event.type !== 'call.bridge')
      await this.giveBack(transaction, tenantId, call, transfer, 'NO_ANSWER');
    // while COMPLETING the pending transfer.bridge finds out
    else if (event.type === 'call.hangup' && transfer.status === 'TALKING')
      await this.giveBack(transaction, tenantId, call, transfer, 'CONSULT_HANGUP');
  }

  /** Nobody answered in time, or the customer has waited for as long as the two Agents may talk. */
  private async endLateConsults(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    nodeId: string,
  ) {
    const late = await transaction.$queryRaw<{ id: string; callUuid: string }[]>`
      SELECT t.id,c.call_uuid AS "callUuid" FROM voice_transfers t
      JOIN voice_managed_calls c ON c.tenant_id=t.tenant_id AND c.interaction_id=t.from_interaction_id
      WHERE t.tenant_id=${tenantId}::uuid AND c.telephony_node_id=${nodeId} AND t.ended_at IS NULL AND t.kind='CONSULT'
        AND ((t.status='RINGING' AND t.consult_expires_at<=clock_timestamp())
          OR (t.status='TALKING' AND t.customer_held_at<=clock_timestamp()-${CONSULT_HOLD_SECONDS}::int*interval '1 second'))`;
    for (const { id, callUuid } of late) {
      const call = await this.findCall(transaction, tenantId, callUuid, nodeId);
      const transfer = await transaction.voiceTransfer.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id } },
      });
      if (call?.interactionId !== transfer.fromInteractionId) continue;
      await this.giveBack(
        transaction,
        tenantId,
        call,
        transfer,
        transfer.status === 'RINGING' ? 'NO_ANSWER' : 'HOLD_LIMIT',
      );
    }
  }

  /** The customer goes back to the first Agent; the second one is let go after that. */
  private async giveBack(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    reason: 'NO_ANSWER' | 'AGENT_CANCELLED' | 'CONSULT_HANGUP' | 'HOLD_LIMIT' | 'BRIDGE_FAILED',
  ) {
    await this.setTransfer(transaction, tenantId, transfer.id, { status: 'RETURNING', reason });
    const first = await this.offer(transaction, tenantId, call.currentOfferId);
    await this.intent(transaction, tenantId, call, first, 'transfer.bridge', undefined, {
      transferId: transfer.id,
      back: true,
    });
    await this.dismissConsultant(transaction, tenantId, call, transfer);
  }

  /** The customer goes to the second Agent; the work changes hands once FreeSWITCH joined them (`settleBridge`). */
  private async handOver(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
  ) {
    await this.setTransfer(transaction, tenantId, transfer.id, { status: 'COMPLETING' });
    await this.intent(
      transaction,
      tenantId,
      call,
      this.consultLeg(transfer),
      'transfer.bridge',
      undefined,
      { transferId: transfer.id },
    );
  }

  /** The first Agent is off the call while the customer waits: whoever is left gets the customer. */
  private async firstAgentLeft(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    now: Date,
  ) {
    if (transfer.status === 'TALKING') await this.handOver(transaction, tenantId, call, transfer);
    else if (transfer.status === 'RINGING' || transfer.status === 'RETURNING')
      await this.waitAgain(transaction, tenantId, call, transfer, now);
    // REQUESTED: only the pending transfer.hold knows whether the customer stays; COMPLETING: the bridge decides
  }

  /** Nobody is left: the customer waits in the queue of the call. */
  private async waitAgain(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    now: Date,
  ) {
    await this.dismissConsultant(transaction, tenantId, call, transfer);
    await this.handOn(transaction, tenantId, call, transfer, call.queueId!, now);
    // a bridge that did not come about can have ended the waiting sound
    const { callUuid, telephonyNodeId } = call;
    this.silent.set(callUuid, { tenantId, telephonyNodeId, callUuid });
  }

  /** FreeSWITCH joined the customer and the second Agent: new work of that Agent, in the queue of the call. */
  private async takeOver(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
    now: Date,
  ) {
    const leg = this.consultLeg(transfer);
    const next = await this.nextSegment(
      transaction,
      tenantId,
      call,
      transfer,
      call.queueId!,
      now,
      leg,
    );
    if (!next) return;
    await transaction.$executeRaw`INSERT INTO voice_managed_offers(tenant_id,id,interaction_id,agent_id,agent_extension,bleg_uuid,assigned_at,expires_at,outcome)
      VALUES(${tenantId}::uuid,${leg.id}::uuid,${next}::uuid,${leg.agentId}::uuid,${leg.agentExtension},${leg.blegUuid}::uuid,
        ${transfer.customerHeldAt},${leg.expiresAt},'ANSWERED')`;
    await transaction.$executeRaw`UPDATE voice_managed_calls SET current_offer_id=${leg.id}::uuid WHERE tenant_id=${tenantId}::uuid AND interaction_id=${next}::uuid`;
    await recordVoiceHandlingAttribution(transaction, {
      tenantId,
      interactionId: next,
      agentId: leg.agentId,
      sourceEventId: `offer:${leg.id}`,
    });
    await transaction.agentStateLog.create({
      data: { tenantId, userId: leg.agentId, state: 'BUSY', reason: next },
    });
    await this.log(transaction, tenantId, next, 'interaction.answered', {
      agentId: leg.agentId,
      offerId: leg.id,
    });
    const taken = await this.findCall(transaction, tenantId, call.callUuid, call.telephonyNodeId);
    // what later steps of any call go by; it finds the two already joined
    await this.intent(transaction, tenantId, taken!, leg, 'call.bridge', undefined, {
      takenOver: true,
    });
  }

  /** The second Agent is not needed any more; free again once their leg has ended (`dispatch`). */
  private async dismissConsultant(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    transfer: CallTransfer,
  ) {
    if (transfer.kind !== 'CONSULT') return;
    if (transfer.consultLegUuid)
      await this.intent(
        transaction,
        tenantId,
        call,
        this.consultLeg(transfer),
        'leg.hangup',
        undefined,
        { transferId: transfer.id },
      );
    else await this.release(transaction, tenantId, transfer.id, transfer.targetAgentId!);
  }

  /** The leg of the second Agent while the two Agents talk, as `readback` takes it */
  private async talkingLeg(
    tenantId: string,
    nodeId: string,
    callUuid: string,
  ): Promise<ManagedVoiceDirectCommand | null> {
    const [leg] = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      (transaction) => transaction.$queryRaw<{ payload: ManagedVoiceDirectCommand }[]>`
      SELECT cmd.payload FROM voice_transfers t
      JOIN voice_managed_commands cmd ON cmd.tenant_id=t.tenant_id AND cmd.transfer_id=t.id AND cmd.command_type='consult.create'
      WHERE t.tenant_id=${tenantId}::uuid AND t.ended_at IS NULL AND t.status='TALKING' AND cmd.telephony_node_id=${nodeId} AND cmd.call_uuid=${callUuid}`,
    );
    return leg?.payload ?? null;
  }

  /** Whether the step of a consult that a command is for has passed. */
  private async consultOver(
    transaction: Prisma.TransactionClient,
    command: ManagedVoiceDirectCommand,
    now: Date,
  ): Promise<boolean> {
    if (
      command.type !== 'consult.create' &&
      command.type !== 'consult.bridge' &&
      command.type !== 'transfer.bridge'
    )
      return false;
    const transfer = await transaction.voiceTransfer.findUnique({
      where: { tenantId_id: { tenantId: command.tenantId, id: command.transferId! } },
      select: { status: true, consultExpiresAt: true },
    });
    if (command.type === 'consult.create')
      return transfer?.status !== 'RINGING' || now >= transfer.consultExpiresAt!;
    if (command.type === 'consult.bridge') return transfer?.status !== 'TALKING';
    return transfer?.status !== (command.back ? 'RETURNING' : 'COMPLETING');
  }

  private async terminal(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    reason: string,
    now: Date,
  ) {
    // #1372 6b a caller who leaves the flow after a queue lost the call is that queue's loss
    const left =
      call.flowPhase === 'FLOW'
        ? await this.flow.leftQueue(transaction, tenantId, call.interactionId)
        : null;
    const changed = await transaction.interaction.updateMany({
      where: { tenantId, id: call.interactionId, state: { in: ['QUEUED', 'ASSIGNED'] } },
      data: {
        state: 'ABANDONED',
        endedAt: now,
        offerExpiresAt: null,
        requeueAt: null,
        ...(left ? { queueId: left } : {}),
      },
    });
    if (!changed.count) return;
    // #1372 6b a flow may also wait with its call in a queue
    if (call.flowPhase === 'FLOW' || call.flowPhase === 'QUEUED')
      await this.flow.abandon(transaction, tenantId, call.interactionId, now);
    await transaction.$executeRaw`UPDATE voice_managed_calls SET terminal_reason=${reason} WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid`;
    const current = await this.offer(transaction, tenantId, call.currentOfferId);
    if (current) {
      await transaction.$executeRaw`UPDATE voice_managed_offers SET outcome='CANCELLED' WHERE tenant_id=${tenantId}::uuid AND id=${current.id}::uuid AND outcome='PENDING'`;
    }
    const offers = await transaction.$queryRaw<
      { id: string }[]
    >`SELECT id FROM voice_managed_offers WHERE tenant_id=${tenantId}::uuid AND interaction_id=${call.interactionId}::uuid`;
    for (const previous of offers) {
      const offer = await this.offer(transaction, tenantId, previous.id);
      await this.intent(transaction, tenantId, call, offer, 'offer.cancel', reason);
    }
    await this.intent(
      transaction,
      tenantId,
      call,
      // the line of a flow call may stay open for its closing message: no Agent has to wait for that
      call.flowPhase ? null : current,
      'call.hangup',
      reason,
      reason === 'QUEUE_WAIT_EXCEEDED'
        ? { notBefore: await this.farewell(transaction, tenantId, call, now) }
        : undefined,
    );
    await this.log(transaction, tenantId, call.interactionId, 'interaction.managed_terminal', {
      reason,
    });
    await this.log(transaction, tenantId, call.interactionId, 'interaction.abandoned', { reason });
  }

  /** Plays the closing message of a queue wait; returns when the line may be ended. */
  private async farewell(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    now: Date,
  ): Promise<Date | undefined> {
    const clips = readQueueAudio(call.queueAudio).timeout;
    if (!this.flowPort || !clips.length) return undefined;
    const lengths = await this.flow.durations(transaction, tenantId, clips);
    const total = clips.reduce((sum, id) => sum + (lengths.get(id) ?? 0), 0);
    if (!total) return undefined;
    this.act(call, { type: 'play', token: FAREWELL_TOKEN, clips });
    return new Date(now.getTime() + total + 1_000);
  }

  private async release(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    interactionId: string,
    agentId: string,
    states: string[] = ['RESERVED'],
  ) {
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended('dc:v1:voice-config:'||${tenantId},0))`;
    await transaction.$queryRaw`SELECT id FROM users WHERE tenant_id=${tenantId}::uuid AND id=${agentId}::uuid FOR UPDATE`;
    const latest = await transaction.agentStateLog.findFirst({
      where: { tenantId, userId: agentId },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    });
    if (!latest || !states.includes(latest.state) || latest.reason !== interactionId) return;
    if (
      await transaction.interaction.findFirst({
        where: { tenantId, agentId, state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] } },
        select: { id: true },
      })
    )
      return;
    // #1325: the call went unanswered, and was one too many in a row
    const [last] = await transaction.$queryRaw<
      { outcome: string }[]
    >`SELECT outcome FROM voice_managed_offers
      WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid AND agent_id=${agentId}::uuid
      ORDER BY assigned_at DESC LIMIT 1`;
    const missed =
      last?.outcome === 'TIMED_OUT' &&
      (await missedOfferLimitReached(transaction, tenantId, agentId));
    await transaction.agentStateLog.create({
      data: {
        tenantId,
        userId: agentId,
        ...(missed
          ? { state: 'BREAK', reason: MISSED_OFFERS_STATE_REASON }
          : { state: 'AVAILABLE', reason: interactionId }),
      },
    });
  }

  private async log(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    interactionId: string,
    type: string,
    payload: Prisma.InputJsonObject,
  ) {
    await transaction.interactionEvent.create({ data: { tenantId, interactionId, type, payload } });
  }

  private async intent(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    call: ManagedCall,
    offer: ManagedOffer | null,
    type: ManagedVoiceDirectCommand['type'],
    reason?: string,
    {
      notBefore,
      transferId,
      ...about
    }: { notBefore?: Date } & Pick<
      ManagedVoiceDirectCommand,
      'transferId' | 'consult' | 'firstLegUuid' | 'back' | 'takenOver' | 'caller'
    > = {},
  ) {
    // the second Agent has no offer before the transfer completes: the command names the request in its place
    const offerId = offer && offer.id !== transferId ? offer.id : null;
    const [existing] = await transaction.$queryRaw<
      { id: string }[]
    >`SELECT id FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid
      AND interaction_id=${call.interactionId}::uuid AND offer_id IS NOT DISTINCT FROM ${offerId}::uuid AND command_type=${type}
      AND transfer_id IS NOT DISTINCT FROM ${transferId ?? null}::uuid`;
    if (existing) {
      if (type === 'offer.cancel' && reason === 'LATE_ANSWER') {
        await transaction.$executeRaw`UPDATE voice_managed_commands SET status='PENDING',confirmed_at=NULL WHERE tenant_id=${tenantId}::uuid AND id=${existing.id}::uuid AND status='CONFIRMED'`;
      }
      return;
    }
    const command: ManagedVoiceDirectCommand = {
      commandId: randomUUID(),
      tenantId,
      telephonyNodeId: call.telephonyNodeId,
      interactionId: call.interactionId,
      callUuid: call.callUuid,
      offerId: offer?.id ?? null,
      blegUuid: offer?.blegUuid ?? randomUUID(),
      type,
      ...(offer
        ? {
            agentId: offer.agentId,
            agentExtension: offer.agentExtension,
            expiresAt: offer.expiresAt.toISOString(),
          }
        : {}),
      ...(reason ? { reason } : {}),
      ...(notBefore ? { notBefore: notBefore.toISOString() } : {}),
      ...(transferId ? { transferId } : {}),
      ...about,
    };
    await transaction.$executeRaw`INSERT INTO voice_managed_commands(tenant_id,id,interaction_id,telephony_node_id,call_uuid,offer_id,command_type,payload,transfer_id)
      VALUES(${tenantId}::uuid,${command.commandId}::uuid,${call.interactionId}::uuid,${call.telephonyNodeId},${call.callUuid},${offerId}::uuid,${type},${JSON.stringify(command)}::jsonb,${transferId ?? null}::uuid)`;
  }

  private async dispatch(tenantId: string, nodeId: string, callUuid: string) {
    const commands = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      (transaction) => transaction.$queryRaw<{ id: string; payload: ManagedVoiceDirectCommand }[]>`
      SELECT id,payload FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND telephony_node_id=${nodeId} AND call_uuid=${callUuid} AND status='PENDING' ORDER BY created_at,id`,
    );
    let changed = false;
    for (const row of commands) {
      if (row.payload.notBefore && Date.now() < Date.parse(row.payload.notBefore)) continue;
      await withTenantDatabaseTransaction(
        this.dispatchDatabase,
        tenantId,
        async (dispatcher) => {
          const [lock] = await dispatcher.$queryRaw<
            { locked: boolean }[]
          >`SELECT pg_try_advisory_xact_lock(hashtextextended('dc:v1:managed-dispatch:'||${tenantId}||':'||${row.payload.callUuid},0)) AS locked`;
          if (!lock.locked) return;
          const [pending] = await dispatcher.$queryRaw<
            { id: string }[]
          >`SELECT id FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND id=${row.id}::uuid AND status='PENDING'`;
          if (!pending) return;
          if (row.payload.type === 'offer.create' || row.payload.type === 'callback.originate') {
            const [cleanup] = await dispatcher.$queryRaw<
              { id: string }[]
            >`SELECT id FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid
          AND interaction_id=${row.payload.interactionId}::uuid AND command_type IN ('offer.cancel','call.hangup') AND status='PENDING' LIMIT 1`;
            if (cleanup) return;
          }
          const call = await this.findCall(
            dispatcher,
            tenantId,
            row.payload.callUuid,
            nodeId,
            false,
          );
          if (!call) return;
          const offer = await this.offer(dispatcher, tenantId, row.payload.offerId);
          const now = await this.now(dispatcher);
          if (
            ((row.payload.type === 'offer.create' || row.payload.type === 'callback.originate') &&
              (!offer ||
                offer.outcome !== 'PENDING' ||
                call.state !== 'ASSIGNED' ||
                now >= offer.expiresAt ||
                now >= call.preanswerDeadline)) ||
            (row.payload.type === 'call.bridge' &&
              (!offer ||
                offer.outcome !== 'ANSWERED' ||
                call.state !== 'ACTIVE' ||
                offer.id !== call.currentOfferId)) ||
            // the call ended before the customer was held
            (row.payload.type === 'transfer.hold' &&
              (call.interactionId !== row.payload.interactionId || call.state !== 'ACTIVE')) ||
            (await this.consultOver(dispatcher, row.payload, now))
          ) {
            await dispatcher.$executeRaw`UPDATE voice_managed_commands SET status='OBSOLETE' WHERE tenant_id=${tenantId}::uuid AND id=${row.id}::uuid AND status='PENDING'`;
            return;
          }
          // checked before FreeSWITCH is asked, so it also ends a hold whose answer could not be stored, and a request
          // that was not sent in time does not move a call that went on since
          const settle = (customer: ManagedVoiceHeldCustomer | 'UNKNOWN') =>
            row.payload.type === 'transfer.hold'
              ? this.settleHold(row.payload, customer)
              : this.settleBridge(row.payload, customer);
          if (await this.holdExpired(dispatcher, row.payload)) {
            await settle('UNKNOWN');
            changed = true;
            return;
          }
          let confirmed: boolean;
          let customer: ManagedVoiceHeldCustomer | undefined;
          try {
            // an incoming call shows its caller whatever the Agent's team may see, as the Workspace does
            const command: ManagedVoiceDirectCommand =
              row.payload.type === 'offer.create' && call.caller
                ? { ...row.payload, caller: call.caller }
                : row.payload.type === 'consult.create' && !/^\+?[0-9]+$/.test(call.caller ?? '')
                  ? { ...row.payload, customerWithheld: true }
                  : row.payload;
            ({ confirmed, customer } = await this.directPort.execute(command));
          } catch (error) {
            const actionRequired =
              error instanceof Error &&
              'code' in error &&
              error.code === 'MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN';
            const lastError = actionRequired
              ? 'MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN'
              : 'DIRECT_PORT_UNCONFIRMED';
            if (actionRequired) {
              const [previous] = await dispatcher.$queryRaw<
                { lastError: string | null }[]
              >`SELECT last_error AS "lastError" FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND id=${row.id}::uuid`;
              if (previous?.lastError !== lastError)
                await this.log(
                  dispatcher,
                  tenantId,
                  row.payload.interactionId,
                  'interaction.managed_reconciliation_required',
                  { reason: lastError, commandId: row.id },
                );
            }
            await dispatcher.$executeRaw`UPDATE voice_managed_commands SET attempts=attempts+1,last_error=${lastError} WHERE tenant_id=${tenantId}::uuid AND id=${row.id}::uuid AND status='PENDING'`;
            return;
          }
          if (row.payload.type === 'transfer.hold' || row.payload.type === 'transfer.bridge') {
            // an answer that does not say where the customer is confirms nothing
            confirmed = confirmed && customer !== undefined;
            if (confirmed) {
              await settle(customer!);
              changed = true;
              return;
            }
          }
          await dispatcher.$executeRaw`UPDATE voice_managed_commands SET attempts=attempts+1,status=${confirmed ? 'CONFIRMED' : 'PENDING'},
            confirmed_at=CASE WHEN ${confirmed} THEN clock_timestamp() ELSE NULL END,last_error=NULL WHERE tenant_id=${tenantId}::uuid AND id=${row.id}::uuid AND status='PENDING'`;
          if (
            confirmed &&
            row.payload.agentId &&
            (row.payload.type === 'offer.cancel' || row.payload.type === 'call.hangup')
          ) {
            await this.release(
              dispatcher,
              tenantId,
              row.payload.interactionId,
              row.payload.agentId,
            );
          }
          // the leg of a second Agent who did not take the customer
          if (
            confirmed &&
            row.payload.type === 'leg.hangup' &&
            row.payload.offerId === row.payload.transferId
          )
            await this.release(
              dispatcher,
              tenantId,
              row.payload.transferId!,
              row.payload.agentId!,
              ['RESERVED', 'BUSY'],
            );
        },
        { timeout: 120000 },
      );
    }
    // the customer is waiting: ring the next Agent (or go back to the first) now, not with the next round
    if (changed) await this.dispatch(tenantId, nodeId, callUuid);
  }
}

function transferAnswer(transfer: { status: string; reason: string | null }) {
  return {
    status: transfer.status as 'REQUESTED',
    ...(transfer.reason ? { reason: transfer.reason } : {}),
  };
}
