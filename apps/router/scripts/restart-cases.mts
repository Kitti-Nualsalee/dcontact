/**
 * Telephony is killed while the phone of an Agent rings (`transfer-acceptance.mjs restart`). FreeSWITCH keeps the
 * call, but what it says meanwhile reaches nobody. The harness is the one of the transfers (`transfer-runner.mts`).
 */
import assert from 'node:assert/strict';
import type { PrismaClient } from '@d-contact/db';

interface Segment {
  id: string;
  state: string;
  reason: string | null;
  agentLeg: string | null;
}
interface Agent {
  agentId: string;
}
interface Harness {
  tenantId: string;
  owner: PrismaClient;
  /** answers after five seconds; the number 2002 */
  slow: Agent;
  /** never answers; the number 2001 */
  silent: Agent;
  api(command: string): Promise<string>;
  until<T>(
    label: string,
    read: () => Promise<T>,
    accept: (value: T) => unknown,
    timeout?: number,
  ): Promise<T>;
  wait(ms: number): Promise<void>;
  exists(channel: string): Promise<boolean>;
  available(): Promise<void>;
  segments(callUuid: string): Promise<Segment[]>;
  ended(callUuid: string, channels: string[]): Promise<Segment[]>;
  dial(number?: string, destination?: string): Promise<{ callUuid: string; phone: string }>;
  call(): Promise<{ callUuid: string; phone: string; interactionId: string; agentLeg: string }>;
  consult(
    interactionId: string,
    targetAgentId: string,
  ): Promise<{
    reach(status: string, timeout?: number): Promise<{ consultLegUuid: string | null }>;
  }>;
  crash(): void;
  start(): void;
  done(name: string, detail: unknown): void;
}

export async function restartCases(harness: Harness) {
  const { tenantId, owner, slow, silent, api, until, wait, exists, segments, ended, dial } =
    harness;
  const { call, consult, crash, start, done } = harness;
  const answered = (leg: string) =>
    until(
      'the phone is answered',
      () => api(`uuid_getvar ${leg} answered_time`),
      (time) => Number(time) > 0,
    );
  async function ringing(destination: string) {
    const { callUuid, phone } = await dial('phone', destination);
    const [row] = await until(
      'the phone rings',
      () => segments(callUuid),
      (rows) => rows[0]?.state === 'ASSIGNED' && rows[0].agentLeg,
    );
    const agentLeg = row!.agentLeg!;
    await until('the leg is there', () => exists(agentLeg), Boolean);
    return { callUuid, phone, agentLeg, interactionId: row!.id };
  }
  const bond = (leg: string, other: string, timeout = 20000) =>
    until(
      'the two are joined',
      () => api(`uuid_getvar ${leg} signal_bond`),
      (value) => value === other,
      timeout,
    );
  const agentState = async (agentId: string) =>
    (
      await owner.agentStateLog.findFirst({
        where: { tenantId, userId: agentId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      })
    )?.state;

  // the Agent answers before the new Telephony is there, within the offer and after its time
  for (const [name, down] of [
    ['answered-while-telephony-was-gone', 0],
    ['answered-and-expired-while-telephony-was-gone', 20000],
  ] as const) {
    const { callUuid, phone, agentLeg } = await ringing('2002');
    crash();
    await answered(agentLeg);
    await wait(down);
    start();
    await bond(agentLeg, callUuid);
    const [active] = await segments(callUuid);
    assert.deepEqual([active!.state, active!.agentLeg], ['ACTIVE', agentLeg]);
    assert.equal(await agentState(slow.agentId), 'BUSY');
    await wait(2500);
    await api(`uuid_kill ${phone} NORMAL_CLEARING`);
    const rows = await ended(callUuid, [callUuid, agentLeg]);
    assert.deepEqual(
      [rows.length, rows[0]!.state, rows[0]!.reason],
      [1, 'WRAPUP', 'CALLER_HANGUP'],
    );
    done(name, rows);
  }

  // nobody answers and the result of the originate is lost: the Agent is free again, the customer still waits
  {
    const { callUuid, phone, agentLeg, interactionId } = await ringing('2001');
    crash();
    await until(
      'the phone stops',
      () => exists(agentLeg),
      (there) => !there,
      30000,
    );
    start();
    const cancel = await until(
      'the offer is cancelled',
      () =>
        owner.voiceManagedCommand.findFirst({
          where: { tenantId, interactionId, commandType: 'offer.cancel' },
        }),
      (command) => command?.status === 'CONFIRMED',
      40000,
    );
    assert.equal(await agentState(silent.agentId), 'AVAILABLE');
    assert.equal(await exists(callUuid), true);
    assert.equal((await segments(callUuid))[0]!.state, 'QUEUED');
    await api(`uuid_kill ${phone} NORMAL_CLEARING`);
    const rows = await ended(callUuid, [callUuid]);
    assert.equal(rows[0]!.reason, 'CALLER_CANCELLED');
    done('killed-while-ringing-frees-the-agent', { rows, attempts: cancel!.attempts });
  }

  // the customer hangs up and the Agent answers, and nobody is told of either
  {
    const { callUuid, phone, agentLeg } = await ringing('2002');
    crash();
    await api(`uuid_kill ${phone} NORMAL_CLEARING`);
    await answered(agentLeg);
    start();
    const rows = await ended(callUuid, [callUuid, agentLeg]);
    assert.deepEqual([rows[0]!.state, rows[0]!.reason], ['ABANDONED', 'CALLER_CANCELLED']);
    await until(
      'the Agent is free',
      () => agentState(slow.agentId),
      (state) => state === 'AVAILABLE',
    );
    done('customer-left-while-telephony-was-gone', rows);
  }

  // the second Agent answers the consult while nobody listens, which lasts longer than the consult may ring
  {
    const { callUuid, phone, interactionId, agentLeg } = await call();
    const asked = await consult(interactionId, slow.agentId);
    const { consultLegUuid } = await asked.reach('RINGING');
    await until('it rings', () => exists(consultLegUuid!), Boolean);
    crash();
    await answered(consultLegUuid!);
    await wait(20000);
    start();
    await asked.reach('TALKING');
    await bond(consultLegUuid!, agentLeg);
    await api(`uuid_kill ${phone} NORMAL_CLEARING`);
    const rows = await ended(callUuid, [callUuid, agentLeg, consultLegUuid!]);
    done('consult-answered-while-telephony-was-gone', rows);
  }

  // the check of the legs, every second, must not come before the event that says who hung up: each call ends at
  // another moment of that second
  {
    const { callUuid, agentLeg } = await ringing('2002');
    crash();
    await answered(agentLeg);
    start();
    await bond(agentLeg, callUuid);
    await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
    await ended(callUuid, [callUuid, agentLeg]);
    const reasons: (string | null)[] = [];
    for (let round = 0; round < 12; round++) {
      const talk = await call();
      await wait(round * 85);
      await api(`uuid_kill ${talk.phone} NORMAL_CLEARING`);
      reasons.push((await ended(talk.callUuid, [talk.callUuid, talk.agentLeg]))[0]!.reason);
    }
    assert.deepEqual(
      reasons,
      reasons.map(() => 'CALLER_HANGUP'),
    );
    done('customer-hangs-up-after-a-restart', { calls: reasons.length });
  }

  // the customer hangs up during the talk while Telephony is gone: the event is lost, the call still ends
  {
    const { callUuid, phone, agentLeg } = await call();
    crash();
    await api(`uuid_kill ${phone} NORMAL_CLEARING`);
    await wait(1000);
    start();
    const rows = await ended(callUuid, [callUuid, agentLeg]);
    assert.deepEqual([rows.length, rows[0]!.state], [1, 'WRAPUP']);
    done('hangup-lost-while-telephony-was-gone', rows);
  }
}
