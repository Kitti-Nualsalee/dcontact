/**
 * #1061 a callback call against real FreeSWITCH and SIPp (started by scripts/callback-acceptance.mjs):
 * the Agent leg rings first, then FreeSWITCH bridges the customer's internal number. Runtime with the real
 * ESL adapter, PostgreSQL with the NOBYPASSRLS application role; no mocks of SIP.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { startManagedCallback } from '../src/managed-callback.js';
import { ManagedVoiceRuntime } from '../src/managed-voice-runtime.js';
import type {
  ManagedVoiceDirectCommand,
  ManagedVoiceEvent,
} from '../src/managed-voice-contracts.js';

const evidence = process.env.CALLBACK_EVIDENCE!;
const nodeId = 'managed-local';
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const source = (name: string) => new URL(`../../telephony/src/${name}.ts`, import.meta.url).href;
const { E1EslCommandClient } = await import(source('e1-esl-command-client'));
const { FreeSwitchManagedVoiceAdapter } = await import(source('managed-voice-adapter'));
const { normalizeManagedVoiceEvent } = await import(source('managed-voice-events'));
const { isLoopbackHelperLeg } = await import(source('freeswitch-normalizer'));
const eslPort = Number(process.env.CALLBACK_ESL_PORT);
const esl = new E1EslCommandClient({
  host: '127.0.0.1',
  port: eslPort,
  password: 'managed-local-only',
});
const adapter = new FreeSwitchManagedVoiceAdapter(esl, nodeId, 'managed.test');
const audit = (value: unknown) =>
  appendFileSync(resolve(evidence, 'runtime.jsonl'), `${JSON.stringify(value)}\n`);

const owner = new PrismaClient();
const application = new PrismaClient({
  datasources: { db: { url: process.env.APPLICATION_DATABASE_URL! } },
});
const dispatcher = new PrismaClient({
  datasources: { db: { url: process.env.APPLICATION_DATABASE_URL! } },
});
const [role] = await application.$queryRaw<{ role: string; bypass: boolean }[]>`
  SELECT current_user AS role, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`;
assert.equal(role.role, 'dcontact_app');
assert.equal(role.bypass, false);

// ── fixture: one tenant, a managed voice queue, three Agents, one customer with two numbers ──
const tenantId = randomUUID();
await owner.tenant.create({
  data: { id: tenantId, name: 'Callback', slug: `callback-${tenantId}`, sipDomain: 'managed.test' },
});
const team = await owner.team.create({ data: { tenantId, name: 'Care' } });
const queue = await owner.queue.create({
  data: {
    tenantId,
    teamId: team.id,
    name: 'Managed',
    channels: ['VOICE'],
    voiceConfigVersion: 1,
    voiceWrapupPolicy: 'VOICE_NOTE_V1',
  },
});
await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${queue.id}::uuid)`;
const destination = await owner.voiceDestination.create({
  data: { tenantId, queueId: queue.id, destination: '2000' },
});
await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason,destination_pool)
  VALUES(${tenantId}::uuid,1,'UAT_EXPLICIT',10,10,10,10,'acceptance',clock_timestamp(),'acceptance','acceptance',${JSON.stringify([{ destinationId: destination.id, telephonyNodeId: nodeId }])}::jsonb)`;
const agents: Record<string, string> = {};
for (const extension of ['1001', '1002', '1003', '1004', '1005']) {
  const user = await owner.user.create({
    data: {
      tenantId,
      teamId: team.id,
      role: 'AGENT',
      displayName: `Agent ${extension}`,
      email: `${extension}-${tenantId}@test.invalid`,
      passwordHash: 'unused',
      extension,
    },
  });
  await owner.agentStateLog.create({ data: { tenantId, userId: user.id, state: 'AVAILABLE' } });
  agents[extension] = user.id;
}
const contact = await owner.contact.create({
  data: { tenantId, displayName: 'Acceptance customer' },
});

// ── runtime with the real adapter and the real event socket ──
const runtime = new ManagedVoiceRuntime(
  application,
  {
    readback: (command: ManagedVoiceDirectCommand) => adapter.readback(command),
    async execute(command: ManagedVoiceDirectCommand) {
      audit({ at: new Date(), command });
      const result = await adapter.execute(command);
      audit({
        at: new Date(),
        commandResult: { commandId: command.commandId, type: command.type, ...result },
      });
      return result;
    },
  },
  dispatcher,
);
assert.equal(await adapter.ready(), true);
let work = Promise.resolve();
const enqueue = (action: () => Promise<unknown>) => {
  work = work
    .then(async () => {
      await action();
    })
    .catch((error: Error) => {
      audit({ fatal: String(error), stack: error.stack });
      console.error(error);
      process.exit(1);
    });
};
const socket = net.createConnection({ host: '127.0.0.1', port: eslPort });
let buffer = Buffer.alloc(0);
let loopbackHelperEvents = 0;
const answeredLegs = new Set<string>();
let stage = 0;
socket.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const end = buffer.indexOf('\n\n');
    if (end < 0) return;
    const header = buffer.subarray(0, end).toString();
    const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1] ?? 0);
    if (buffer.length < end + 2 + length) return;
    const body = buffer.subarray(end + 2, end + 2 + length).toString();
    buffer = buffer.subarray(end + 2 + length);
    if (stage === 0) {
      socket.write('auth managed-local-only\n\n');
      stage = 1;
      continue;
    }
    if (stage === 1) {
      assert.match(header, /\+OK accepted/);
      socket.write(
        'event json CHANNEL_ANSWER CHANNEL_BRIDGE CHANNEL_HANGUP_COMPLETE BACKGROUND_JOB\n\n',
      );
      stage = 2;
      continue;
    }
    if (!body || !/text\/event-json/.test(header)) continue;
    const event = JSON.parse(body);
    if (event['Event-Name'] === 'BACKGROUND_JOB') {
      enqueue(() => adapter.backgroundJob(event['Job-UUID']));
      continue;
    }
    if (event.variable_dcontact_tenant_id !== tenantId) continue;
    if (event['Event-Name'] === 'CHANNEL_ANSWER') answeredLegs.add(event['Unique-ID']);
    // as apps/telephony/src/main.ts: a loopback B leg carries copies of the dcontact_* variables but is not a leg of the call
    if (isLoopbackHelperLeg(event)) {
      loopbackHelperEvents++;
      continue;
    }
    // the filter must catch every B leg, including its CHANNEL_CREATE
    assert.doesNotMatch(String(event['Channel-Name'] ?? ''), /^loopback\/.*-b$/);
    enqueue(async () => {
      const normalized: ManagedVoiceEvent | undefined = normalizeManagedVoiceEvent(
        event,
        tenantId,
        nodeId,
      );
      audit({
        at: new Date(),
        raw: { name: event['Event-Name'], leg: event['Unique-ID'], cause: event['Hangup-Cause'] },
        event: normalized,
      });
      if (normalized) await runtime.handle(normalized);
    });
  }
});
let busy = false;
const pump = setInterval(() => {
  if (busy) return;
  busy = true;
  void (async () => {
    await runtime.heartbeat(tenantId, nodeId);
    await runtime.tick(tenantId, nodeId);
    await runtime.flushCommands(tenantId, nodeId);
  })()
    .catch((error: Error) => audit({ pumpRetry: String(error) }))
    .finally(() => {
      busy = false;
    });
}, 200);
await runtime.heartbeat(tenantId, nodeId);
await wait(500);

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeout: number) {
  const end = Date.now() + timeout;
  let last: T | undefined;
  while (Date.now() < end) {
    last = await read();
    if (accept(last)) return last;
    await wait(200);
  }
  throw new Error(`waiting exceeded ${timeout}ms; last ${JSON.stringify(last)}`);
}
const call = (interactionId: string) =>
  owner.$queryRaw<
    { state: string; answered: boolean; reason: string | null; attribution: number }[]
  >`
    SELECT i.state::text AS state, (i.answered_at IS NOT NULL) AS answered, c.terminal_reason AS reason,
      (SELECT count(*)::int FROM voice_interaction_handling_attributions a WHERE a.tenant_id=i.tenant_id AND a.interaction_id=i.id) AS attribution
      FROM interactions i JOIN voice_managed_calls c ON c.tenant_id=i.tenant_id AND c.interaction_id=i.id
     WHERE i.id=${interactionId}::uuid`.then((rows) => rows[0]!);
const start = (agent: string, number: string) =>
  withTenantDatabaseTransaction(application, tenantId, (transaction) =>
    startManagedCallback(transaction, {
      tenantId,
      queueId: queue.id,
      agentId: agents[agent]!,
      contactId: contact.id,
      destination: number,
      callbackId: randomUUID(),
    }),
  );
async function legsGone(started: { interactionId: string; callUuid: string }) {
  const [command] = await owner.$queryRaw<{ payload: ManagedVoiceDirectCommand }[]>`
    SELECT payload FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND interaction_id=${started.interactionId}::uuid AND command_type='callback.originate'`;
  return until(
    () => adapter.readback(command!.payload),
    (legs) => !legs.callerExists && !legs.blegExists,
    15000,
  );
}
const cases: { name: string; detail: unknown }[] = [];

// 1. the Agent answers, the customer answers and hangs up after 3 seconds
{
  const started = await start('1001', '1201');
  const active = await until(
    () => call(started.interactionId),
    (row) => row.state === 'ACTIVE',
    25000,
  );
  assert.equal(active.attribution, 1);
  const ended = await until(
    () => call(started.interactionId),
    (row) => row.state === 'WRAPUP',
    25000,
  );
  assert.equal(ended.answered, true);
  assert.equal(ended.reason, 'CALLER_HANGUP');
  const legs = await legsGone(started);
  const [{ policy }] = await owner.$queryRaw<
    { policy: string }[]
  >`SELECT voice_wrapup_policy::text AS policy FROM interactions WHERE id=${started.interactionId}::uuid`;
  assert.equal(policy, 'VOICE_NOTE_V1');
  cases.push({
    name: 'agent-answers-customer-answers-and-hangs-up',
    detail: { ended, legs, policy },
  });
}

// 2. the Agent answers but the customer is busy: the attempt ends in wrap-up for the Agent to record it
{
  const started = await start('1003', '1202');
  await until(
    () => call(started.interactionId),
    (row) => row.answered,
    25000,
  );
  const ended = await until(
    () => call(started.interactionId),
    (row) => row.state === 'WRAPUP',
    25000,
  );
  const legs = await legsGone(started);
  cases.push({ name: 'agent-answers-customer-busy-wrapup', detail: { ended, legs } });
}

// 3. the Agent does not answer D-Phone within 20 seconds: the call is abandoned, never offered to another Agent
{
  const started = await start('1002', '1201');
  const ended = await until(
    () => call(started.interactionId),
    (row) => row.state === 'ABANDONED',
    35000,
  );
  assert.equal(ended.answered, false);
  assert.equal(ended.reason, 'CALLBACK_NOT_ANSWERED');
  const legs = await legsGone(started);
  const [{ offers }] = await owner.$queryRaw<
    { offers: number }[]
  >`SELECT count(*)::int AS offers FROM voice_managed_offers WHERE tenant_id=${tenantId}::uuid AND interaction_id=${started.interactionId}::uuid`;
  assert.equal(offers, 1);
  cases.push({ name: 'agent-no-answer-abandoned-not-reoffered', detail: { ended, legs, offers } });
}

/**
 * Tone power per 250 ms window of an 8 kHz 16-bit PCM WAV (Goertzel). Ringback is 440+480 Hz; the test customer beeps
 * at 1 kHz after it answers
 */
function heardTones(path: string) {
  const wav = readFileSync(path);
  let offset = 12;
  let rate = 0;
  let data: Buffer | undefined;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'fmt ') rate = wav.readUInt32LE(offset + 12);
    if (id === 'data') {
      data = wav.subarray(offset + 8, offset + 8 + size);
      break;
    }
    offset += 8 + size;
  }
  assert.ok(data && rate > 0, 'recording is not a PCM WAV');
  const samples = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.length / 2));
  const power = (window: Int16Array, frequency: number) => {
    const k = 2 * Math.cos((2 * Math.PI * frequency) / rate);
    let previous = 0;
    let before = 0;
    for (const sample of window) {
      const next = sample / 32768 + k * previous - before;
      before = previous;
      previous = next;
    }
    return (previous * previous + before * before - k * previous * before) / window.length;
  };
  const size = rate / 4;
  const windows: { at: number; ring440: number; ring480: number; beep1000: number }[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    const window = samples.subarray(start, start + size);
    windows.push({
      at: start / rate,
      ring440: power(window, 440),
      ring480: power(window, 480),
      beep1000: power(window, 1000),
    });
  }
  return windows;
}

// 4. UAT test customer 1990: the Agent (a listening loopback) hears ringback while the customer rings, then the
//    customer's 1 kHz beeps after it answers; the customer hangs up and the call goes to wrap-up
{
  const started = await start('1004', '1990');
  const active = await until(
    () => call(started.interactionId),
    (row) => row.state === 'ACTIVE' && row.answered,
    25000,
  );
  assert.equal(active.attribution, 1);
  // ACTIVE means the Agent answered; the test customer answers about 3 seconds later
  await until(async () => answeredLegs.has(started.callUuid), Boolean, 10000);
  await wait(2000);
  assert.match(await esl.request(`api uuid_kill ${started.callUuid} NORMAL_CLEARING`), /^\+OK/);
  const ended = await until(
    () => call(started.interactionId),
    (row) => row.state === 'WRAPUP',
    25000,
  );
  const legs = await legsGone(started);
  const recording = resolve(evidence, `agent-heard-${started.callUuid}.wav`);
  await until(async () => existsSync(recording), Boolean, 5000);
  const windows = heardTones(recording);
  const firstBeep = windows.findIndex((window) => window.beep1000 > 1 && window.ring440 < 0.01);
  assert.ok(firstBeep > 0, `the Agent never heard the test customer: ${JSON.stringify(windows)}`);
  const ringing = windows
    .slice(0, firstBeep)
    .filter((window) => window.ring440 > 1 && window.ring480 > 1);
  // US ringback is 2 s on, 4 s off; the customer rings 3 s, so at least 1.5 s of the first 2 s is ringback
  assert.ok(
    ringing.length >= 6,
    `no ringback before the customer answered: ${JSON.stringify(windows)}`,
  );
  cases.push({
    name: 'agent-hears-ringback-then-test-customer-answers',
    detail: {
      ended,
      legs,
      ringbackSeconds: ringing.length / 4,
      customerAnsweredAtSecond: windows[firstBeep]!.at,
    },
  });
}

// 5. UAT test customer 1992 is busy: the attempt ends in wrap-up like a busy SIP customer
{
  const started = await start('1005', '1992');
  await until(
    () => call(started.interactionId),
    (row) => row.answered,
    25000,
  );
  const ended = await until(
    () => call(started.interactionId),
    (row) => row.state === 'WRAPUP',
    25000,
  );
  const legs = await legsGone(started);
  cases.push({ name: 'test-customer-busy-wrapup', detail: { ended, legs } });
}
// the test customer loopbacks produced B leg events with copied variables, and they were ignored
assert.ok(loopbackHelperEvents > 0);

writeFileSync(resolve(evidence, 'result.json'), JSON.stringify({ status: 'PASS', cases }, null, 2));
clearInterval(pump);
socket.destroy();
await Promise.all([owner.$disconnect(), application.$disconnect(), dispatcher.$disconnect()]);
process.exit(0);
