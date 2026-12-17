/**
 * #1267 queue transfer against real FreeSWITCH (started by scripts/transfer-acceptance.mjs): the managed part of
 * Telephony with its recordings, PostgreSQL with the NOBYPASSRLS application role. The phones are FreeSWITCH calling
 * itself over SIP: the first Agent sends 700 Hz, the second 1500 Hz and the customer 1000 Hz, so every recording tells
 * who was on the call.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PrismaClient } from '@d-contact/db';
import { ManagedVoiceRuntime } from '../src/managed-voice-runtime.js';
import { restartCases } from './restart-cases.mjs';

const evidence = process.env.TRANSFER_EVIDENCE!;
const port = Number(process.env.TRANSFER_ESL_PORT);
const sipIp = process.env.TRANSFER_SIP_IP!;
const password = 'managed-local-only';
const nodeId = 'managed-local';
const tenantId = randomUUID();
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const telephonySource = (name: string) =>
  import(new URL(`../../telephony/src/${name}.ts`, import.meta.url).href);
const { E1EslCommandClient } = await telephonySource('e1-esl-command-client');
const { FreeSwitchCommandAdapter } = await telephonySource('freeswitch-command-adapter');
const { parkedCallAsCreated } = await telephonySource('freeswitch-normalizer');
const recording = await telephonySource('managed-voice-recording');
const managed = await telephonySource('managed-voice-telephony');
const { TelephonyRecordingLifecycle } = await telephonySource('recording-lifecycle');
const publisher = await telephonySource('telephony-event-publisher');

const audit = (value: object) =>
  appendFileSync(
    resolve(evidence, 'runtime.jsonl'),
    `${JSON.stringify({ at: new Date(), ...value })}\n`,
  );
const owner = new PrismaClient();
const [application, dispatcher] = [0, 1].map(
  () => new PrismaClient({ datasources: { db: { url: process.env.APPLICATION_DATABASE_URL! } } }),
) as [PrismaClient, PrismaClient];
const eslClient = new E1EslCommandClient({ host: '127.0.0.1', port, password });
const api = (command: string): Promise<string> => eslClient.request(`api ${command}`);

// ── fixture: three queues of their own team with one Agent each ──
await owner.tenant.create({
  data: { id: tenantId, name: 'Transfer', slug: `transfer-${tenantId}`, sipDomain: 'managed.test' },
});
async function queueWithAgent(name: string, extension: string) {
  const team = await owner.team.create({ data: { tenantId, name } });
  const queue = await owner.queue.create({
    data: {
      tenantId,
      teamId: team.id,
      name,
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
      recordingEnabled: true,
      recordingChannelLayout: 'STEREO',
    },
  });
  await owner.voiceManagedQueuePolicy.create({ data: { tenantId, queueId: queue.id } });
  const agent = await owner.user.create({
    data: {
      tenantId,
      teamId: team.id,
      role: 'AGENT',
      displayName: name,
      email: `${extension}-${tenantId}@test.invalid`,
      passwordHash: 'unused',
      extension,
    },
  });
  const skill = await owner.skill.create({
    data: { tenantId, teamId: team.id, name, code: name.toUpperCase(), voiceConfigVersion: 1 },
  });
  await owner.queueSkill.create({
    data: { tenantId, queueId: queue.id, skillId: skill.id, minLevel: 2 },
  });
  await owner.agentSkill.create({
    data: { tenantId, userId: agent.id, skillId: skill.id, level: 3 },
  });
  return { queueId: queue.id, agentId: agent.id };
}
const first = await queueWithAgent('First', '1001');
const second = await queueWithAgent('Second', '1002');
const silent = await queueWithAgent('Silent', '1003');
// this phone rings for five seconds before it is answered
const slow = await queueWithAgent('Slow', '1004');
// #1316: nobody is registered on the phone of the first of these two
const away = await queueWithAgent('Away', '1005');
const standIn = await queueWithAgent('StandIn', '1006');
await owner.$transaction(async (transaction) => {
  await transaction.$executeRaw`SET LOCAL session_replication_role = replica`;
  const { teamId } = await transaction.queue.findUniqueOrThrow({ where: { id: away.queueId } });
  await transaction.user.update({ where: { id: standIn.agentId }, data: { teamId } });
  const { skillId } = await transaction.queueSkill.findFirstOrThrow({
    where: { tenantId, queueId: away.queueId },
  });
  await transaction.agentSkill.create({
    data: { tenantId, userId: standIn.agentId, skillId, level: 3 },
  });
});
const destinations = await Promise.all(
  [first, silent, slow, away].map(({ queueId }, index) =>
    owner.voiceDestination.create({
      data: { tenantId, queueId, destination: `200${index}`, voiceConfigVersion: 1 },
    }),
  ),
);
await owner.tenantVoiceProvisioningPolicy.create({
  data: {
    tenantId,
    revision: 1,
    sourceKind: 'UAT_EXPLICIT',
    accountsLimit: 10,
    agentsLimit: 10,
    voiceQueuesLimit: 5,
    skillsLimit: 5,
    approvedByOperatorSubject: 'transfer-acceptance',
    approvedAt: new Date(),
    approvalRef: '#1267',
    reason: 'isolated SIP acceptance',
    destinationPool: destinations.map(({ id }) => ({ destinationId: id, telephonyNodeId: nodeId })),
  },
});

// ── Telephony as main.ts wires it, with a switch to lose what FreeSWITCH answers ──
let closeFails = false;
let fault: ((command: string) => 'before' | 'after' | undefined) | undefined;
const recordings = new TelephonyRecordingLifecycle(
  application,
  new FreeSwitchCommandAdapter(eslClient, 'managed.test', nodeId),
  {
    // the directory of the container is the evidence directory here
    prepare: async ({ telephonyPath }: { telephonyPath: string }) => {
      const directory = dirname(telephonyPath.replace('/evidence', evidence));
      mkdirSync(directory, { recursive: true });
      chmodSync(directory, 0o777);
    },
    archive: async ({ telephonyPath }: { telephonyPath: string }) => {
      const bytes = readFileSync(telephonyPath.replace('/evidence', evidence)).length;
      audit({ archived: telephonyPath, bytes });
    },
  },
  '/evidence/recordings',
);
const recordingTasks = new publisher.RecordingTaskQueue();
const segmentRecordings = new recording.SegmentRecordings({
  database: application,
  esl: eslClient,
  recordings,
  recordingTasks,
  eventId: randomUUID,
  now: () => new Date().toISOString(),
  log: (message: string, error: unknown) => audit({ message, error: String(error) }),
});
const closeSegment = segmentRecordings.close.bind(segmentRecordings);
segmentRecordings.close = async (...call: unknown[]) => {
  await closeSegment(...call);
  if (closeFails) throw new Error('closed, but the answer is lost');
};
type Source = Record<string, string>;
/** One life of Telephony: nothing it keeps in memory outlives `crash` */
function startTelephony() {
  let crashed = false;
  const trigger = new recording.ManagedRecordingTrigger({
    telephonyNodeId: nodeId,
    eventId: randomUUID,
    now: () => new Date().toISOString(),
  });
  const telephony = new managed.ManagedVoiceTelephony({
    nodeId,
    database: application,
    dispatchDatabase: dispatcher,
    esl: {
      request: async (command: string) => {
        if (crashed) throw new Error('this Telephony is gone');
        const lose = fault?.(command);
        if (lose === 'before') throw new Error('lost before FreeSWITCH');
        const answer = await eslClient.request(command);
        if (/setvar|transfer|bridge|broadcast|kill|originate/.test(command))
          audit({ esl: command, answer });
        if (lose === 'after') throw new Error('lost after FreeSWITCH');
        return answer;
      },
    },
    directory: new managed.TenantSipDomainDirectory(owner),
    // flows are on, as on Solo: the runtime then also hears the end of the waiting sound
    voicePrompts: { paths: async () => [] },
    segmentRecordings,
    log: (message: string, error?: unknown) => audit({ message, error: String(error ?? '') }),
  });
  const record = async (source: Source) => {
    const event = trigger.decide(source, tenantId);
    if (!event) return;
    audit({ recording: event.type });
    await publisher.publishTelephonyCallEvent(event, {
      recordings,
      recordingTasks,
      publish: async () => {},
      hangupRecordingBudgetMs: 0,
    });
  };
  const events = new managed.KeyedSerialQueue((error: unknown) => audit({ event: String(error) }));
  async function onEvent(parsed: Source) {
    if (parsed['Event-Name'] === 'BACKGROUND_JOB')
      return telephony.backgroundJob(parsed['Job-UUID'], parsed._body);
    if (parsed['Event-Name'] === 'PLAYBACK_STOP' || parsed['Event-Name'] === 'DTMF') {
      await telephony.voiceFlowEvent(parsed);
      return;
    }
    if (crashed) return;
    audit({
      name: parsed['Event-Name'],
      leg: parsed['Unique-ID'],
      to: parsed['Caller-Destination-Number'],
      cause: parsed['Hangup-Cause'],
      disposition: parsed.variable_sip_hangup_disposition,
    });
    const source: Source | undefined =
      parsed['Event-Name'] === 'CHANNEL_PARK'
        ? parkedCallAsCreated(parsed, (callUuid: string) => telephony.isKnownCall(callUuid))
        : parsed;
    if (!source) return;
    if (managed.isManagedOfferLeg(source))
      return recording.routeManagedOfferLegWithRecording(
        source,
        () => managed.routeManagedOfferLeg(source, telephony.routing),
        record,
      );
    // the far ends of the phones are channels too; only a call to the number of the queue is a customer
    if (
      !/^200[0-3]$/.test(source['Caller-Destination-Number']!) ||
      source.variable_domain_name === undefined
    )
      return;
    if ((await managed.routeManagedCall(source, tenantId, telephony.routing)) !== 'legacy')
      await record(source);
  }
  const socket = net.createConnection({ host: '127.0.0.1', port });
  let buffer = Buffer.alloc(0);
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
      if (stage === 0) socket.write(`auth ${password}\n\n`);
      if (stage === 1)
        socket.write(
          'event json CHANNEL_CREATE CHANNEL_PARK CHANNEL_ANSWER CHANNEL_BRIDGE CHANNEL_HANGUP_COMPLETE DTMF PLAYBACK_STOP BACKGROUND_JOB\n\n',
        );
      if (stage === 2) telephony.setSubscribed(/\+OK/.test(header));
      if (stage < 3) {
        stage++;
        continue;
      }
      if (!body) continue;
      const parsed = JSON.parse(body) as Source;
      void events.run(managed.managedEventKey(parsed), () => onEvent(parsed));
    }
  });
  telephony.start();
  return {
    stop: () => telephony.stop(),
    /** as a killed process: no event and no answer of FreeSWITCH reaches it any more, and it tells nobody */
    crash: () => {
      crashed = true;
      socket.destroy();
      telephony.stop = async () => undefined;
      for (const timer of telephony.timers) clearInterval(timer);
    },
  };
}
let telephony = startTelephony();

async function until<T>(
  label: string,
  read: () => Promise<T>,
  accept: (value: T) => unknown,
  timeout = 20000,
): Promise<T> {
  const end = Date.now() + timeout;
  let last: T | undefined;
  while (Date.now() < end) {
    last = await read();
    if (accept(last)) return last;
    await wait(100);
  }
  throw new Error(`${label}: waiting exceeded ${timeout}ms; last ${JSON.stringify(last)}`);
}
await until('readiness', () => owner.voiceManagedRuntimeReadiness.count(), Boolean);

// ── one call ──
const router = new ManagedVoiceRuntime(application, {
  execute: () => Promise.reject(new Error('Telephony sends the commands')),
});
async function available() {
  // in this order they have been free the longest
  for (const { agentId } of [first, second, silent, slow, away, standIn]) {
    await owner.$transaction(async (transaction) => {
      // the wrap-up of the case before is not what is tried here
      await transaction.$executeRaw`SET LOCAL session_replication_role = replica`;
      await transaction.$executeRaw`UPDATE interactions SET state='COMPLETED' WHERE tenant_id=${tenantId}::uuid AND agent_id=${agentId}::uuid AND state='WRAPUP'`;
      await transaction.agentStateLog.create({
        data: { tenantId, userId: agentId, state: 'AVAILABLE' },
      });
    });
  }
}
interface Segment {
  id: string;
  callUuid: string;
  segment: number;
  state: string;
  agentId: string | null;
  reason: string | null;
  agentLeg: string | null;
}
const segments = (callUuid: string) => owner.$queryRaw<Segment[]>`
  SELECT i.id,c.call_uuid AS "callUuid",c.segment,i.state::text AS state,i.agent_id AS "agentId",c.terminal_reason AS reason,
    o.bleg_uuid::text AS "agentLeg"
  FROM voice_managed_calls c JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
  LEFT JOIN voice_managed_offers o ON o.tenant_id=c.tenant_id AND o.id=c.current_offer_id
  WHERE c.tenant_id=${tenantId}::uuid AND c.call_uuid=${callUuid} ORDER BY c.segment`;
const exists = async (channel: string) => (await api(`uuid_exists ${channel}`)) === 'true';
/** the customer calls the queue; `phone` is the channel of the customer's own phone */
async function dial(number = 'phone', destination = '2000') {
  await available();
  const known = new Set(
    (await owner.voiceManagedCall.findMany({ select: { callUuid: true } })).map((c) => c.callUuid),
  );
  const phone = randomUUID();
  const heard = `/evidence/customer-heard-${phone}.wav`;
  const reply = await api(
    `originate {origination_uuid=${phone},RECORD_READ_ONLY=true,execute_on_answer='record_session ${heard}'}sofia/managed/${destination}@${sipIp}:5060 ${number} XML managed`,
  );
  assert.match(reply, /^\+OK/);
  const { callUuid } = (await until(
    'new call',
    () => owner.voiceManagedCall.findMany({ select: { callUuid: true } }),
    (calls) => calls.some((item) => !known.has(item.callUuid)),
  ))!.find((item) => !known.has(item.callUuid))!;
  return { callUuid, phone, heard };
}
/** and the Agent of the queue answers */
async function call(number = 'phone') {
  const { callUuid, phone, heard } = await dial(number);
  const talking = await until(
    'first Agent',
    async () => (await segments(callUuid))[0]!,
    (row) => row.state === 'ACTIVE',
  );
  await bridgeConfirmed(talking.id);
  // long enough to be told apart in the recordings
  await wait(2500);
  return { callUuid, phone, heard, interactionId: talking.id, agentLeg: talking.agentLeg! };
}
const bridgeConfirmed = (interactionId: string) =>
  until(
    'bridge',
    () =>
      owner.voiceManagedCommand.findFirst({
        where: { tenantId, interactionId, commandType: 'call.bridge' },
        select: { status: true },
      }),
    (command) => command?.status === 'CONFIRMED',
    40000,
  );
async function transfer(interactionId: string, targetQueueId: string) {
  const transferId = randomUUID();
  assert.deepEqual(
    await router.requestQueueTransfer({
      tenantId,
      transferId,
      interactionId,
      agentId: first.agentId,
      targetQueueId,
    }),
    { status: 'REQUESTED' },
  );
  return () =>
    owner.voiceTransfer.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: transferId } } });
}
/** #1267 T5: the first Agent asks another one about the call */
async function consult(interactionId: string, targetAgentId = second.agentId) {
  const transferId = randomUUID();
  assert.deepEqual(
    await router.requestConsult({
      tenantId,
      transferId,
      interactionId,
      agentId: first.agentId,
      targetAgentId,
    }),
    { status: 'REQUESTED' },
  );
  const read = () =>
    owner.voiceTransfer.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: transferId } } });
  return {
    reach: (status: string, timeout = 20000) =>
      until(status, read, (row) => row.status === status, timeout),
    act: (action: 'COMPLETE' | 'RETURN') =>
      router.consultAction({ tenantId, transferId, agentId: first.agentId, action }),
  };
}
/** the two Agents talk: the customer is with neither */
async function agentsTalk(asked: Awaited<ReturnType<typeof consult>>, agentLeg: string) {
  const { consultLegUuid } = await asked.reach('TALKING');
  await until(
    'the Agents are joined',
    () => api(`uuid_getvar ${consultLegUuid} signal_bond`),
    (bond) => bond === agentLeg,
  );
  await wait(1500);
  return consultLegUuid!;
}
const secondTalks = (callUuid: string) =>
  until(
    'second Agent',
    () => segments(callUuid),
    (rows) => rows.length === 2 && rows[1]!.state === 'ACTIVE',
  );
async function ended(callUuid: string, channels: string[]) {
  await until(
    'every leg ends',
    async () => (await Promise.all(channels.map(exists))).some(Boolean),
    (any) => !any,
  );
  // the legs are gone before the Router has handled the event that says so
  return until(
    'the work ends',
    () => segments(callUuid),
    (rows) => rows.every(({ state }) => !['QUEUED', 'ASSIGNED', 'ACTIVE'].includes(state)),
  );
}

/** Tones per quarter second of one side of an 8 kHz 16-bit WAV (Goertzel) */
function tones(path: string, side = 0) {
  const wav = readFileSync(path);
  const channels = wav.readUInt16LE(22);
  const rate = wav.readUInt32LE(24);
  const data = wav.subarray(wav.indexOf('data') + 8);
  const size = rate / 4;
  const windows: string[] = [];
  for (let start = 0; (start + size) * channels * 2 <= data.length; start += size) {
    const power = (frequency: number) => {
      const k = 2 * Math.cos((2 * Math.PI * frequency) / rate);
      let [previous, before] = [0, 0];
      for (let index = 0; index < size; index++) {
        const sample = data.readInt16LE(((start + index) * channels + side) * 2) / 32768;
        [previous, before] = [sample + k * previous - before, previous];
      }
      return (previous * previous + before * before - k * previous * before) / size;
    };
    const heard = { first: 700, second: 1500, customer: 1000, waiting: 440 };
    windows.push(
      Object.entries(heard)
        .filter(([, frequency]) => power(frequency) > 0.5)
        .map(([name]) => name)
        .join('+') || '-',
    );
  }
  return windows;
}
const local = (path: string) => path.replace('/evidence', evidence);
const files = async (interactionId: string) =>
  owner.recording.findMany({ where: { tenantId, interactionId } });
const cases: { name: string; detail: unknown }[] = [];
async function finish() {
  writeFileSync(resolve(evidence, 'result.json'), JSON.stringify(cases, null, 2));
  await telephony.stop();
  await Promise.all([owner, application, dispatcher].map((client) => client.$disconnect()));
  process.exit(0);
}

if (process.env.TRANSFER_SUITE === 'restart') {
  await restartCases({
    tenantId,
    owner,
    slow,
    silent,
    api,
    until,
    wait,
    exists,
    available,
    segments,
    ended,
    dial,
    call,
    consult,
    crash: () => telephony.crash(),
    start: () => {
      telephony = startTelephony();
    },
    done: (name, detail) => cases.push({ name, detail }),
  });
  await finish();
}

// 1. the whole way: the customer keeps the call, each Agent has a recording, the call ends with the second Agent
{
  const { callUuid, phone, heard, interactionId, agentLeg } = await call();
  const status = await transfer(interactionId, second.queueId);
  const rows = await secondTalks(callUuid);
  assert.equal((await status()).status, 'COMPLETED');
  assert.deepEqual([rows[0]!.state, rows[0]!.reason], ['WRAPUP', 'TRANSFERRED']);
  assert.equal(rows[1]!.agentId, second.agentId);
  await bridgeConfirmed(rows[1]!.id);
  assert.equal(await exists(agentLeg), false, 'the first Agent is off the call');
  assert.notEqual(await api(`uuid_getvar ${callUuid} park_after_bridge`), 'true');
  await wait(3000);
  assert.match(await api(`uuid_kill ${rows[1]!.agentLeg} NORMAL_CLEARING`), /^\+OK/);
  const last = await ended(callUuid, [callUuid, phone, rows[1]!.agentLeg!]);
  assert.equal(last[1]!.state, 'WRAPUP');
  const [[one], [two]] = await until(
    'both recordings are archived',
    () => Promise.all([files(interactionId), files(rows[1]!.id)]),
    (all) => all.every((found) => found.length === 1 && found[0]!.archivedAt),
  );
  assert.ok(one!.endedAt! <= two!.startedAt);
  // the recorded leg is the customer's: left is what the customer says, right is what the customer hears
  const [before, after] = [
    tones(local(one!.telephonyPath!), 1),
    tones(local(two!.telephonyPath!), 1),
  ];
  const customer = [tones(local(one!.telephonyPath!)), tones(local(two!.telephonyPath!))];
  const whole = tones(local(heard));
  const detail = { before, after, customer, whole };
  writeFileSync(resolve(evidence, 'tones.json'), JSON.stringify(detail));
  assert.ok(before.filter((tone) => tone === 'first').length >= 6, 'the first recording');
  assert.ok(!before.some((tone) => /second|waiting/.test(tone)), 'nothing after the first Agent');
  assert.ok(after.filter((tone) => tone === 'second').length >= 6, 'the second recording');
  assert.ok(!after.some((tone) => /first|waiting/.test(tone)), 'nothing before the second Agent');
  assert.ok(customer.every((side) => side.filter((tone) => tone === 'customer').length >= 6));
  // the customer heard the first Agent, ringing, then the second Agent, in that order
  const order = whole.filter((tone) => tone !== '-').filter((tone, i, all) => tone !== all[i - 1]);
  assert.match(order.join(' '), /first.*waiting.*second/);
  cases.push({ name: 'second-agent-takes-the-same-customer', detail });
}

// 2. the first Agent hangs up before the customer is held: the call ends as it always did
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  fault = (command) => (command.includes(' park_after_bridge true') ? 'before' : undefined);
  const status = await transfer(interactionId, second.queueId);
  await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
  const rows = await ended(callUuid, [callUuid, phone]);
  fault = undefined;
  const { status: result } = await until(
    'the request ends',
    status,
    (row) => row.status !== 'REQUESTED',
  );
  assert.deepEqual([rows.length, rows[0]!.state, result], [1, 'WRAPUP', 'AGENT_LEFT']);
  cases.push({ name: 'first-agent-leaves-before-the-hold', detail: rows });
}

// 2b. the first Agent hangs up once FreeSWITCH keeps the customer, while Telephony is still at it
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  fault = (command) => (command.includes('uuid_transfer') ? 'before' : undefined);
  const status = await transfer(interactionId, second.queueId);
  await until(
    'the customer is kept',
    () => api(`uuid_getvar ${callUuid} park_after_bridge`),
    (value) => value === 'true',
  );
  await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
  fault = undefined;
  const rows = await secondTalks(callUuid);
  assert.equal((await status()).status, 'COMPLETED');
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, rows[1]!.agentLeg!]);
  assert.equal(last[1]!.reason, 'CALLER_HANGUP');
  cases.push({ name: 'first-agent-leaves-during-the-hold', detail: last });
}

// 3. nobody answers in the target queue and the customer hangs up
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const status = await transfer(interactionId, silent.queueId);
  const ringing = await until(
    'the third Agent rings',
    () => segments(callUuid),
    (rows) => rows[1]?.state === 'ASSIGNED' && rows[1].agentLeg,
  );
  await until('it rings', () => exists(ringing[1]!.agentLeg!), Boolean);
  await until(
    'the first Agent is free',
    () => exists(agentLeg),
    (there) => !there,
  );
  assert.equal(await exists(callUuid), true, 'the customer outlives the leg of the first Agent');
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, ringing[1]!.agentLeg!]);
  assert.deepEqual([last[0]!.state, last[1]!.state], ['WRAPUP', 'ABANDONED']);
  assert.equal((await status()).status, 'COMPLETED');
  assert.equal((await files(last[1]!.id)).length, 0);
  cases.push({ name: 'customer-leaves-while-waiting', detail: last });
}

// 4. the customer is held but the answer is lost: the command comes again and the call is handed on once
{
  const { callUuid, phone, interactionId } = await call();
  let lost = 0;
  fault = (command) =>
    command.includes('uuid_broadcast') && lost < 2 && ++lost ? 'after' : undefined;
  const status = await transfer(interactionId, second.queueId);
  const rows = await secondTalks(callUuid);
  fault = undefined;
  assert.equal(lost, 2);
  assert.equal((await status()).status, 'COMPLETED');
  await bridgeConfirmed(rows[1]!.id);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, rows[1]!.agentLeg!]);
  assert.equal(last.length, 2);
  cases.push({ name: 'lost-answer-hands-on-once', detail: last });
}

// 5. FreeSWITCH held the customer but never says so: after the limit the customer is back with the first Agent
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  fault = (command) => (command.includes('uuid_broadcast') ? 'after' : undefined);
  const status = await transfer(interactionId, second.queueId);
  const failed = await until(
    'the request ends',
    status,
    (row) => row.status !== 'REQUESTED',
    40000,
  );
  assert.deepEqual([failed.status, failed.reason], ['FAILED', 'HOLD_FAILED']);
  await bridgeConfirmed(interactionId);
  fault = undefined;
  assert.equal(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  assert.notEqual(await api(`uuid_getvar ${callUuid} park_after_bridge`), 'true');
  const rows = await segments(callUuid);
  assert.deepEqual([rows.length, rows[0]!.state], [1, 'ACTIVE']);
  await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, phone]);
  assert.equal(last[0]!.state, 'WRAPUP');
  cases.push({ name: 'unreadable-customer-goes-back-to-the-agent', detail: last });
}

// 5b. the same when the recording is already closed but the transfer cannot go on
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  closeFails = true;
  const status = await transfer(interactionId, second.queueId);
  const failed = await until(
    'the request ends',
    status,
    (row) => row.status !== 'REQUESTED',
    40000,
  );
  closeFails = false;
  assert.deepEqual([failed.status, failed.reason], ['FAILED', 'HOLD_FAILED']);
  await bridgeConfirmed(interactionId);
  assert.equal(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  const [file] = await files(interactionId);
  assert.ok(file!.endedAt);
  assert.ok(!tones(local(file!.telephonyPath!), 1).some((tone) => /waiting/.test(tone)));
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, agentLeg]);
  assert.deepEqual([last.length, last[0]!.state], [1, 'WRAPUP']);
  cases.push({ name: 'unclosed-recording-goes-back-to-the-agent', detail: last });
}

// 6. a customer whose phone sends nothing (muted) keeps the call too
{
  const { callUuid, phone, interactionId, agentLeg } = await call('quiet-phone');
  const status = await transfer(interactionId, second.queueId);
  const rows = await secondTalks(callUuid);
  await bridgeConfirmed(rows[1]!.id);
  await wait(1000);
  assert.deepEqual([await exists(callUuid), await exists(agentLeg)], [true, false]);
  assert.equal((await status()).status, 'COMPLETED');
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, rows[1]!.agentLeg!]);
  assert.equal(last[1]!.state, 'WRAPUP');
  cases.push({ name: 'customer-without-sound-is-kept', detail: last });
}

const changes = (windows: string[]) =>
  windows.filter((tone) => tone !== '-').filter((tone, i, all) => tone !== all[i - 1]);
const archived = (interactionId: string) =>
  until(
    'the recording is archived',
    () => files(interactionId),
    (found) => found.length === 1 && found[0]!.archivedAt,
  );

// 7. T5: the Agents talk, then the second takes the customer. Nobody records the customer waiting or the Agents
{
  const { callUuid, phone, heard, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId);
  const secondLeg = await agentsTalk(asked, agentLeg);
  assert.notEqual(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  await asked.act('COMPLETE');
  const rows = await secondTalks(callUuid);
  await asked.reach('COMPLETED');
  assert.deepEqual([rows[0]!.reason, rows[1]!.agentLeg], ['TRANSFERRED', secondLeg]);
  await bridgeConfirmed(rows[1]!.id);
  await until(
    'the first Agent is free',
    () => exists(agentLeg),
    (there) => !there,
  );
  await wait(2500);
  assert.equal(await api(`uuid_getvar ${secondLeg} signal_bond`), callUuid);
  assert.match(await api(`uuid_kill ${secondLeg} NORMAL_CLEARING`), /^\+OK/);
  const last = await ended(callUuid, [callUuid, phone, secondLeg]);
  assert.equal(last[1]!.state, 'WRAPUP');
  const [one] = await archived(interactionId);
  const [two] = await archived(rows[1]!.id);
  const before = tones(local(one!.telephonyPath!), 1);
  const after = tones(local(two!.telephonyPath!), 1);
  const whole = tones(local(heard));
  cases.push({
    name: 'second-agent-is-asked-then-takes-the-customer',
    detail: { before, after, whole },
  });
  writeFileSync(resolve(evidence, 'consult-tones.json'), JSON.stringify(cases.at(-1)));
  assert.deepEqual(changes(before), ['first']);
  assert.deepEqual(changes(after), ['second']);
  assert.match(changes(whole).join(' '), /^first.*waiting.*second$/);
  assert.equal((await files(interactionId)).length, 1);
}

// 8. T5: the first Agent goes back; the same file goes on without the part in between
{
  const { callUuid, phone, heard, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId);
  const secondLeg = await agentsTalk(asked, agentLeg);
  await asked.act('RETURN');
  await asked.reach('RETURNED');
  await until(
    'the second Agent is free',
    () => exists(secondLeg),
    (there) => !there,
  );
  await wait(2500);
  assert.equal(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  assert.notEqual(await api(`uuid_getvar ${callUuid} park_after_bridge`), 'true');
  await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, phone, agentLeg]);
  assert.deepEqual([last.length, last[0]!.state], [1, 'WRAPUP']);
  const [file] = await archived(interactionId);
  const recorded = tones(local(file!.telephonyPath!), 1);
  const whole = tones(local(heard));
  cases.push({ name: 'first-agent-goes-back-to-the-customer', detail: { recorded, whole } });
  writeFileSync(resolve(evidence, 'return-tones.json'), JSON.stringify(cases.at(-1)));
  assert.deepEqual(changes(recorded), ['first']);
  // more than what was recorded before the customer was held
  assert.ok(recorded.filter((tone) => tone === 'first').length >= 16, 'it went on');
  assert.match(changes(whole).join(' '), /^first.*waiting.*first$/);
}

// 9. T5: nobody answers, the customer sends no sound, and the Agent had paused the recording: it stays paused
{
  const { callUuid, phone, interactionId, agentLeg } = await call('quiet-phone');
  const [file] = await files(interactionId);
  await api(`uuid_record ${callUuid} pause ${file!.telephonyPath}`);
  await owner.recording.update({
    where: { id: file!.id },
    data: { pauseIntervals: [{ startedAt: new Date().toISOString() }], captureState: 'PAUSED' },
  });
  const asked = await consult(interactionId, silent.agentId);
  const { consultLegUuid } = await asked.reach('RINGING');
  const { reason } = await asked.reach('RETURNED', 40000);
  assert.equal(reason, 'NO_ANSWER');
  await until(
    'the silent Agent is free',
    () => exists(consultLegUuid!),
    (there) => !there,
  );
  await wait(2500);
  assert.equal(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  await ended(callUuid, [callUuid, agentLeg]);
  const [closed] = await archived(interactionId);
  const recorded = tones(local(closed!.telephonyPath!), 1);
  assert.ok(recorded.filter((tone) => tone === 'first').length <= 14, 'the pause was kept');
  assert.ok(!recorded.some((tone) => /waiting/.test(tone)));
  cases.push({ name: 'nobody-answers-the-consult', detail: recorded });
}

// 10. T5: the first Agent hangs up while the two talk: the second has the customer at once
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId);
  const secondLeg = await agentsTalk(asked, agentLeg);
  await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
  const rows = await secondTalks(callUuid);
  await bridgeConfirmed(rows[1]!.id);
  await wait(1500);
  assert.equal(await api(`uuid_getvar ${secondLeg} signal_bond`), callUuid);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, secondLeg]);
  assert.equal(last[1]!.reason, 'CALLER_HANGUP');
  const [one] = await archived(interactionId);
  assert.deepEqual(changes(tones(local(one!.telephonyPath!), 1)), ['first']);
  assert.equal((await archived(rows[1]!.id)).length, 1);
  cases.push({ name: 'first-agent-leaves-during-the-consult', detail: last });
}

// 11. T5: the first Agent hangs up while the second still rings: the customer waits in the queue again
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId, silent.agentId);
  const { consultLegUuid } = await asked.reach('RINGING');
  await until('it rings', () => exists(consultLegUuid!), Boolean);
  await api(`uuid_kill ${agentLeg} NORMAL_CLEARING`);
  await asked.reach('AGENT_LEFT');
  await until(
    'the silent Agent is free',
    () => exists(consultLegUuid!),
    (there) => !there,
  );
  assert.equal(await exists(callUuid), true);
  // the only Agent of that queue is ready again, and takes the same customer as new work
  await available();
  const rows = await secondTalks(callUuid);
  await bridgeConfirmed(rows[1]!.id);
  await wait(1500);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  await ended(callUuid, [callUuid, rows[1]!.agentLeg!]);
  const [one] = await archived(interactionId);
  const [two] = await archived(rows[1]!.id);
  const recorded = [one, two].map((file) => changes(tones(local(file!.telephonyPath!), 1)));
  assert.deepEqual(recorded, [['first'], ['first']]);
  cases.push({ name: 'first-agent-leaves-while-it-rings', detail: rows });
}

// 12. T5: the customer hangs up while the two talk: both Agents are let go and there is no new work
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId);
  const secondLeg = await agentsTalk(asked, agentLeg);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, agentLeg, secondLeg]);
  await asked.reach('CUSTOMER_LEFT');
  assert.deepEqual([last.length, last[0]!.reason], [1, 'CALLER_HANGUP']);
  assert.deepEqual(changes(tones(local((await archived(interactionId))[0]!.telephonyPath!), 1)), [
    'first',
  ]);
  cases.push({ name: 'customer-leaves-during-the-consult', detail: last });
}

// 13. T5: the second Agent is gone when the customer is handed over: the first has the customer again
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId);
  const secondLeg = await agentsTalk(asked, agentLeg);
  fault = (command) =>
    command.includes(`uuid_bridge ${callUuid} ${secondLeg}`) ? 'before' : undefined;
  await asked.act('COMPLETE');
  await api(`uuid_kill ${secondLeg} NORMAL_CLEARING`);
  const { reason } = await asked.reach('RETURNED');
  fault = undefined;
  assert.equal(reason, 'BRIDGE_FAILED');
  await wait(1500);
  assert.equal(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, agentLeg]);
  assert.deepEqual([last.length, last[0]!.state], [1, 'WRAPUP']);
  cases.push({ name: 'second-agent-is-gone-at-the-handover', detail: last });
}

// 14. T5: the customer is handed over but the answers are lost: it happens once
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const asked = await consult(interactionId);
  const secondLeg = await agentsTalk(asked, agentLeg);
  let lost = 0;
  fault = (command) =>
    command.includes(`uuid_bridge ${callUuid}`) && lost < 2 && ++lost ? 'after' : undefined;
  await asked.act('COMPLETE');
  const rows = await secondTalks(callUuid);
  fault = undefined;
  assert.ok(lost >= 1);
  await asked.reach('COMPLETED');
  await bridgeConfirmed(rows[1]!.id);
  await wait(1500);
  await api(`uuid_kill ${secondLeg} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, phone, secondLeg]);
  assert.equal(last.length, 2);
  assert.deepEqual(changes(tones(local((await archived(rows[1]!.id))[0]!.telephonyPath!), 1)), [
    'second',
  ]);
  cases.push({ name: 'lost-answer-hands-over-once', detail: last });
}

// 15. #1316: the phone of the Agent is not registered: the next Agent rings long before the time of the offer
{
  const { callUuid, phone } = await dial('phone', '2003');
  const since = Date.now();
  const [talking] = await until(
    'the other Agent talks',
    () => segments(callUuid),
    (rows) => rows[0]?.state === 'ACTIVE',
    10000,
  );
  const tookMs = Date.now() - since;
  assert.equal(talking!.agentId, standIn.agentId);
  const offers = await owner.voiceManagedOffer.findMany({
    where: { tenantId, interactionId: talking!.id },
    orderBy: { assignedAt: 'asc' },
    select: { agentId: true, outcome: true },
  });
  assert.deepEqual(offers, [
    { agentId: away.agentId, outcome: 'UNREACHED' },
    { agentId: standIn.agentId, outcome: 'ANSWERED' },
  ]);
  await bridgeConfirmed(talking!.id);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, talking!.agentLeg!]);
  cases.push({ name: 'unregistered-phone-is-passed-over', detail: { tookMs, last } });
}

// 16. #1316: the same for the second Agent of a consult: the customer is back with the first at once
{
  const { callUuid, phone, interactionId, agentLeg } = await call();
  const since = Date.now();
  const asked = await consult(interactionId, away.agentId);
  const { reason } = await asked.reach('RETURNED', 12000);
  assert.equal(reason, 'NO_ANSWER');
  const tookMs = Date.now() - since;
  assert.equal(await api(`uuid_getvar ${agentLeg} signal_bond`), callUuid);
  await api(`uuid_kill ${phone} NORMAL_CLEARING`);
  const last = await ended(callUuid, [callUuid, agentLeg]);
  cases.push({
    name: 'unregistered-second-agent-gives-the-customer-back',
    detail: { tookMs, last },
  });
}

await finish();
