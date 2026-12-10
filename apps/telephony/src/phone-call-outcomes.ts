/**
 * #1112 Phone step 2 (ADR-040): what happened to a Phone call, kept as the user's Phone history.
 *
 * - FreeSWITCH events of the two legs (`dcontact_phone_call_id`): the user's phone answering, the number answering
 *   and the end of the call with its hangup cause and who ended it
 * - the user's hang up request (`hangup_requested_at`, written by the API): this node kills the legs it dialled
 * - a sweep of calls whose legs are gone without an event (a lost ESL connection), and the 180-day retention
 *
 * Every write is conditional on the current status, so a late or repeated event cannot move a call backwards.
 *
 * Step 3, inbound calls (`direction` INBOUND, `remote_leg` = the caller): when one of the user's devices answers, the
 * caller is answered and bridged to it. The originate's result decides a call no device answered (declined or
 * missed), and the caller hanging up first stops the devices ringing.
 */
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import type { ManagedVoiceEslTransport } from './managed-voice-adapter.js';
import { PHONE_CALL_VARIABLE } from './phone-call-dispatcher.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAUSE = /^[A-Z_]{1,64}$/;
/** history is kept 180 days (ADR-040, owner decision 3) */
export const PHONE_HISTORY_DAYS = 180;
/** a call still DIALING this long after dispatch, with no leg left, is closed */
const STALE_AFTER_MS = 3 * 60_000;
const SWEEP_EVERY_MS = 60_000;
const RETENTION_EVERY_MS = 60 * 60_000;
/** a hang up request is sent again if the call is still live after this */
const KILL_RETRY_MS = 10_000;

export type PhoneLegEvent =
  | { kind: 'answer'; tenantId: string; callId: string; legUuid: string }
  | {
      kind: 'hangup';
      tenantId: string;
      callId: string;
      legUuid: string;
      cause: string;
      /** this leg's far end hung up (`recv_bye`/`recv_cancel`/`recv_refuse`) */
      farEndHungUp: boolean;
    };

/** reads a FreeSWITCH event of a Phone leg; anything else, or a malformed one, is undefined */
export function phoneLegEvent(event: Record<string, unknown>): PhoneLegEvent | undefined {
  const callId = event[PHONE_CALL_VARIABLE];
  const tenantId = event.variable_dcontact_tenant_id;
  const legUuid = event['Unique-ID'];
  if (typeof callId !== 'string' || !UUID.test(callId)) return undefined;
  if (typeof tenantId !== 'string' || !UUID.test(tenantId)) return undefined;
  if (typeof legUuid !== 'string' || !UUID.test(legUuid)) return undefined;
  const name = event['Event-Name'];
  if (name === 'CHANNEL_ANSWER') return { kind: 'answer', tenantId, callId, legUuid };
  if (name !== 'CHANNEL_HANGUP_COMPLETE') return undefined;
  const rawCause = event['Hangup-Cause'];
  const cause = typeof rawCause === 'string' && CAUSE.test(rawCause) ? rawCause : 'UNKNOWN';
  const disposition = event.variable_sip_hangup_disposition;
  return {
    kind: 'hangup',
    tenantId,
    callId,
    legUuid,
    cause,
    farEndHungUp: typeof disposition === 'string' && disposition.startsWith('recv_'),
  };
}

/**
 * Who ended a call, from the number's leg. Before the number answered, the user's phone hanging up cancels the number's
 * leg (ORIGINATOR_CANCEL); otherwise the number did not take the call (no answer, busy, refused) or the route failed.
 * After it answered, the far end of the number's leg hanging up means the number ended it; a normal clearing from our
 * side is the user's phone hanging up (the bridge ends it), anything else (media timeout, shutdown) is the system
 */
export function remoteEndedBy(input: {
  answered: boolean;
  hangupRequested: boolean;
  cause: string;
  farEndHungUp: boolean;
}): 'USER' | 'REMOTE' | 'SYSTEM' {
  if (input.hangupRequested) return 'USER';
  if (input.answered)
    return input.farEndHungUp ? 'REMOTE' : input.cause === 'NORMAL_CLEARING' ? 'USER' : 'SYSTEM';
  if (input.cause === 'ORIGINATOR_CANCEL') return 'USER';
  if (
    ['NO_ANSWER', 'NO_USER_RESPONSE', 'USER_BUSY', 'CALL_REJECTED', 'UNALLOCATED_NUMBER'].includes(
      input.cause,
    )
  )
    return 'REMOTE';
  return 'SYSTEM';
}

/** causes of the user's phone ending the call before it answered that mean the user stopped it */
// NO_USER_RESPONSE is SIP 480, what the D-Phone apps send when the user declines (SIP.js reject()); a phone that does
// not answer times out with NO_ANSWER instead
const USER_DEVICE_CAUSES = ['CALL_REJECTED', 'USER_BUSY', 'ORIGINATOR_CANCEL', 'NO_USER_RESPONSE'];

/**
 * The end of a call whose user's phone never answered, from its hangup event or FreeSWITCH's `-ERR` for the originate,
 * whichever comes first: both give the same result. The user declining or asking to hang up is a cancelled call;
 * anything else (not registered, not answered, the route) is a failed one
 */
export function deviceEnd(
  cause: string,
  hangupRequested: boolean,
): { status: 'ENDED'; endedBy: 'USER' } | { status: 'FAILED'; reason: string } {
  if (hangupRequested || USER_DEVICE_CAUSES.includes(cause))
    return { status: 'ENDED', endedBy: 'USER' };
  return { status: 'FAILED', reason: `ORIGINATE_${cause}`.slice(0, 64) };
}

/**
 * An inbound call no device answered: the user declined it (or asked to hang up) or it was missed. The caller hears
 * busy when the user declined, otherwise no answer
 */
export function inboundDeviceEnd(
  cause: string,
  hangupRequested: boolean,
): { endedBy: 'USER' | 'SYSTEM'; callerCause: 'USER_BUSY' | 'NO_ANSWER' } {
  return hangupRequested || USER_DEVICE_CAUSES.includes(cause)
    ? { endedBy: 'USER', callerCause: 'USER_BUSY' }
    : { endedBy: 'SYSTEM', callerCause: 'NO_ANSWER' };
}

export interface PhoneCallOutcomesOptions {
  database: PrismaClient;
  esl: ManagedVoiceEslTransport;
  nodeId: string;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

type FollowUp =
  | { kind: 'bridge'; callerUuid: string; deviceUuid: string }
  | { kind: 'stopDevices' }
  | { kind: 'checkRemote'; remoteUuid: string };

interface LiveCall {
  id: string;
  status: string;
  direction: string;
  deviceLegUuid: string;
  remoteLegUuid: string;
  deviceAnswered: boolean;
  hangupRequested: boolean;
  stale: boolean;
  /** dispatched long enough ago that FreeSWITCH has created the user's leg */
  settled: boolean;
}

/** a call is asked to end before its first leg exists: kill again rather than conclude it is gone */
const SETTLE_MS = 5_000;

export class PhoneCallOutcomes {
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;
  private queue: Promise<void> = Promise.resolve();
  private readonly killed = new Map<string, number>();
  private readonly swept = new Map<string, number>();
  private readonly retained = new Map<string, number>();

  constructor(private readonly options: PhoneCallOutcomesOptions) {
    this.now = options.now ?? Date.now;
    this.log =
      options.log ?? ((message, detail) => console.error(`[telephony] ${message}`, detail));
  }

  /** records a FreeSWITCH event of a Phone leg; resolves when it is stored */
  event(event: PhoneLegEvent): Promise<void> {
    return this.serial(event.callId, () => this.record(event));
  }

  /** FreeSWITCH refused the originate (`-ERR <cause>`): the user's phone never answered */
  originateError(tenantId: string, callId: string, cause: string): Promise<void> {
    return this.serial(callId, async () => {
      const caller = await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        async (transaction): Promise<{ uuid: string; cause: string } | undefined> => {
          const call = await this.lock(transaction, tenantId, callId);
          if (!call || call.status !== 'DIALING' || call.deviceAnswered) return undefined;
          if (call.direction !== 'INBOUND') {
            await this.endBeforeDevice(transaction, tenantId, callId, cause, call.hangupRequested);
            return undefined;
          }
          const end = inboundDeviceEnd(cause, call.hangupRequested);
          await this.end(transaction, tenantId, callId, cause, end.endedBy);
          return { uuid: call.remoteLegUuid, cause: end.callerCause };
        },
      );
      // the caller is still waiting in park
      if (caller) await this.options.esl.request(`api uuid_kill ${caller.uuid} ${caller.cause}`);
    });
  }

  /** one write at a time, so an answer is stored before the hangup that follows it */
  private serial(callId: string, work: () => Promise<unknown>): Promise<void> {
    const next = this.queue.then(() =>
      work().then(
        () => undefined,
        (error: unknown) =>
          this.log('phone call event not recorded', {
            callId,
            error: error instanceof Error ? error.message : String(error),
          }),
      ),
    );
    this.queue = next;
    return next;
  }

  private async lock(transaction: Prisma.TransactionClient, tenantId: string, callId: string) {
    const [call] = await transaction.$queryRaw<
      {
        status: string;
        direction: string;
        remoteLegUuid: string;
        deviceAnswered: boolean;
        hangupRequested: boolean;
      }[]
    >`
      SELECT status, direction, remote_leg_uuid::text AS "remoteLegUuid",
             device_answered_at IS NOT NULL AS "deviceAnswered",
             hangup_requested_at IS NOT NULL AS "hangupRequested"
      FROM phone_calls WHERE tenant_id = ${tenantId}::uuid AND id = ${callId}::uuid FOR UPDATE`;
    return call;
  }

  private endBeforeDevice(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    callId: string,
    cause: string,
    hangupRequested: boolean,
  ) {
    const end = deviceEnd(cause, hangupRequested);
    return end.status === 'ENDED'
      ? this.end(transaction, tenantId, callId, cause, end.endedBy)
      : transaction.$executeRaw`
          UPDATE phone_calls SET status = 'FAILED', failure_reason = ${end.reason}
          WHERE tenant_id = ${tenantId}::uuid AND id = ${callId}::uuid AND status = 'DIALING'
            AND device_answered_at IS NULL`;
  }

  /**
   * Any leg of the call other than the number's is the user's phone: the extension may be registered on more than one
   * device, and FreeSWITCH rings each with its own channel, so the answering one may not be `device_leg_uuid`
   */
  private async record(event: PhoneLegEvent) {
    const next = await withTenantDatabaseTransaction(
      this.options.database,
      event.tenantId,
      async (transaction): Promise<FollowUp | undefined> => {
        const key = Prisma.sql`tenant_id = ${event.tenantId}::uuid AND id = ${event.callId}::uuid`;
        if (event.kind === 'answer') {
          const call = await this.lock(transaction, event.tenantId, event.callId);
          if (!call || call.status !== 'DIALING') return undefined;
          if (event.legUuid === call.remoteLegUuid) {
            await transaction.$executeRaw`
              UPDATE phone_calls SET status = 'ANSWERED', answered_at = clock_timestamp()
              WHERE ${key} AND status = 'DIALING'`;
            return undefined;
          }
          if (call.direction === 'INBOUND' && (call.deviceAnswered || call.hangupRequested))
            return undefined;
          await transaction.$executeRaw`
            UPDATE phone_calls SET device_answered_at = coalesce(device_answered_at, clock_timestamp())
            WHERE ${key} AND status = 'DIALING'`;
          // inbound: the caller waits unanswered in park until a device answers
          return call.direction === 'INBOUND'
            ? { kind: 'bridge', callerUuid: call.remoteLegUuid, deviceUuid: event.legUuid }
            : undefined;
        }
        const call = await this.lock(transaction, event.tenantId, event.callId);
        if (!call || (call.status !== 'DIALING' && call.status !== 'ANSWERED')) return undefined;
        if (event.legUuid === call.remoteLegUuid) {
          const inboundUnanswered = call.direction === 'INBOUND' && call.status === 'DIALING';
          await this.end(
            transaction,
            event.tenantId,
            event.callId,
            event.cause,
            inboundUnanswered
              ? call.hangupRequested
                ? 'USER'
                : 'REMOTE'
              : remoteEndedBy({
                  answered: call.status === 'ANSWERED',
                  hangupRequested: call.hangupRequested,
                  cause: event.cause,
                  farEndHungUp: event.farEndHungUp,
                }),
          );
          // the caller gave up: stop every device that still rings
          return inboundUnanswered ? { kind: 'stopDevices' } : undefined;
        }
        // another device of the same extension answered first
        if (event.cause === 'LOSE_RACE') return undefined;
        // inbound: a device that stops ringing does not end the call, the originate's result does
        if (call.direction === 'INBOUND' && !call.deviceAnswered) return undefined;
        if (!call.deviceAnswered) {
          await this.endBeforeDevice(
            transaction,
            event.tenantId,
            event.callId,
            event.cause,
            call.hangupRequested,
          );
          return undefined;
        }
        // the user's phone answered and hung up before the number did: the number's leg reports the end, if it exists
        return call.status === 'DIALING'
          ? { kind: 'checkRemote', remoteUuid: call.remoteLegUuid }
          : undefined;
      },
    );
    if (!next) return;
    if (next.kind === 'bridge') return this.bridge(event, next.callerUuid, next.deviceUuid);
    if (next.kind === 'stopDevices') {
      await this.options.esl.request(
        `api hupall ORIGINATOR_CANCEL dcontact_phone_call_id ${event.callId}`,
      );
      return;
    }
    if (event.kind !== 'hangup') return;
    if ((await this.options.esl.request(`api uuid_exists ${next.remoteUuid}`)).trim() === 'true')
      return;
    await withTenantDatabaseTransaction(this.options.database, event.tenantId, (transaction) =>
      this.end(
        transaction,
        event.tenantId,
        event.callId,
        event.cause,
        event.farEndHungUp ? 'USER' : 'SYSTEM',
      ),
    );
  }

  /**
   * Inbound: answers the caller and bridges it to the device that answered. If the caller is already gone the
   * device is hung up, and the caller's hangup event ends the call
   */
  private async bridge(event: PhoneLegEvent, callerUuid: string, deviceUuid: string) {
    const esl = this.options.esl;
    // uuid_bridge with an unanswered leg drops it with DESTINATION_OUT_OF_ORDER (#979)
    const answered = (await esl.request(`api uuid_answer ${callerUuid}`)).startsWith('+OK');
    const bridged =
      answered &&
      (await esl.request(`api uuid_bridge ${callerUuid} ${deviceUuid}`)).startsWith('+OK');
    if (bridged) return;
    this.log('phone inbound call not bridged', { callId: event.callId });
    await esl.request(`api uuid_kill ${deviceUuid} NORMAL_CLEARING`);
    if ((await esl.request(`api uuid_exists ${callerUuid}`)).trim() !== 'true')
      await withTenantDatabaseTransaction(this.options.database, event.tenantId, (transaction) =>
        this.end(transaction, event.tenantId, event.callId, 'ORIGINATOR_CANCEL', 'REMOTE'),
      );
  }

  private end(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    callId: string,
    cause: string,
    endedBy: 'USER' | 'REMOTE' | 'SYSTEM',
  ) {
    return transaction.$executeRaw`
      UPDATE phone_calls SET status = 'ENDED', ended_at = clock_timestamp(), hangup_cause = ${cause},
        ended_by = ${endedBy}
      WHERE tenant_id = ${tenantId}::uuid AND id = ${callId}::uuid AND status IN ('DIALING', 'ANSWERED')`;
  }

  /**
   * One pass for a tenant, from the dispatch loop: hang up the calls the user asked to end, close the calls this node
   * dialled whose legs are gone, and delete history older than 180 days
   */
  async maintain(tenantId: string): Promise<void> {
    const now = this.now();
    const sweep = now - (this.swept.get(tenantId) ?? 0) >= SWEEP_EVERY_MS;
    const live = await withTenantDatabaseTransaction(
      this.options.database,
      tenantId,
      (transaction) => transaction.$queryRaw<LiveCall[]>`
        SELECT id::text, status, direction, device_leg_uuid::text AS "deviceLegUuid",
               remote_leg_uuid::text AS "remoteLegUuid",
               device_answered_at IS NOT NULL AS "deviceAnswered",
               hangup_requested_at IS NOT NULL AS "hangupRequested",
               dispatched_at < clock_timestamp() - ${`${STALE_AFTER_MS} milliseconds`}::interval AS stale,
               dispatched_at < clock_timestamp() - ${`${SETTLE_MS} milliseconds`}::interval AS settled
        FROM phone_calls
        WHERE tenant_id = ${tenantId}::uuid AND status IN ('DIALING', 'ANSWERED')
          AND telephony_node_id = ${this.options.nodeId}
          AND (hangup_requested_at IS NOT NULL OR ${sweep})
        ORDER BY created_at LIMIT 50`,
    );
    if (sweep) this.swept.set(tenantId, now);
    for (const call of live) {
      if (call.hangupRequested) await this.hangUp(tenantId, call, now);
      else if (call.stale) await this.closeIfGone(tenantId, call);
    }
    if (now - (this.retained.get(tenantId) ?? 0) >= RETENTION_EVERY_MS) {
      this.retained.set(tenantId, now);
      const deleted = await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (transaction) => transaction.$executeRaw`
          DELETE FROM phone_calls WHERE tenant_id = ${tenantId}::uuid
            AND created_at < clock_timestamp() - ${`${PHONE_HISTORY_DAYS} days`}::interval
            AND status IN ('PENDING', 'ENDED', 'FAILED')`,
      );
      if (deleted > 0) this.log('phone history expired', { tenantId, deleted });
    }
    for (const [id, at] of this.killed) if (now - at > 10 * KILL_RETRY_MS) this.killed.delete(id);
  }

  private async hangUp(tenantId: string, call: LiveCall, now: number) {
    if (!call.settled) {
      // just dialled: the legs may not exist yet, so kill what exists and look again on the next pass
      await this.legsGone(call, 'NORMAL_CLEARING');
      return;
    }
    const last = this.killed.get(call.id);
    if (last !== undefined && now - last < KILL_RETRY_MS) return;
    this.killed.set(call.id, now);
    const gone = await this.legsGone(call, 'NORMAL_CLEARING');
    // the events of the killed legs end the call; with no leg left there is no event to wait for
    if (gone)
      await withTenantDatabaseTransaction(this.options.database, tenantId, (transaction) =>
        this.end(transaction, tenantId, call.id, 'NORMAL_CLEARING', 'USER'),
      );
  }

  private async closeIfGone(tenantId: string, call: LiveCall) {
    if (!(await this.legsGone(call))) return;
    this.log('phone call closed without an end event', { callId: call.id });
    await withTenantDatabaseTransaction(this.options.database, tenantId, (transaction) =>
      call.status === 'DIALING' && !call.deviceAnswered
        ? transaction.$executeRaw`
            UPDATE phone_calls SET status = 'FAILED', failure_reason = 'NO_RESULT'
            WHERE tenant_id = ${tenantId}::uuid AND id = ${call.id}::uuid AND status = 'DIALING'`
        : this.end(transaction, tenantId, call.id, 'UNKNOWN', 'SYSTEM'),
    );
  }

  /** true when neither leg exists on this node's FreeSWITCH; with `kill`, kills the legs that do */
  private async legsGone(call: LiveCall, kill?: string): Promise<boolean> {
    let gone = true;
    for (const leg of [call.remoteLegUuid, call.deviceLegUuid]) {
      const exists = (await this.options.esl.request(`api uuid_exists ${leg}`)).trim() === 'true';
      if (!exists) continue;
      gone = false;
      // an incoming call the user declines from the screen: the caller hears busy, as when declined on the phone
      const cause =
        kill &&
        leg === call.remoteLegUuid &&
        call.direction === 'INBOUND' &&
        call.status === 'DIALING' &&
        !call.deviceAnswered
          ? 'USER_BUSY'
          : kill;
      if (cause) await this.options.esl.request(`api uuid_kill ${leg} ${cause}`);
    }
    // the user's devices ring as one fork with uuids FreeSWITCH picks, so `device_leg_uuid` is only a placeholder:
    // they are killed by the call's variable, after the number's leg got its own cause
    if (kill)
      await this.options.esl.request(`api hupall ${kill} dcontact_phone_call_id ${call.id}`);
    return gone;
  }
}
