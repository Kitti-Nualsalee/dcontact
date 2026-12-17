// #1315/#1123: how soon the real main.ts of Telephony is back with FreeSWITCH, against real FreeSWITCH, Kafka and
// PostgreSQL. Killed, its old Kafka member still has a session, so the command group lets the new one in only later
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const prefix = `telephony-start-${randomUUID().slice(0, 8)}`;
const evidence = mkdtempSync(resolve(tmpdir(), `${prefix}-`));
const images = {
  postgres: 'postgres@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea',
  freeswitch:
    'safarov/freeswitch@sha256:f156e01a96d48944078ed7f0e24304be63ea15f6466cf607a0aeb6cb47761da7',
  redpanda: 'redpandadata/redpanda:v24.2.7',
};
/** a killed Telephony has FreeSWITCH back within this, whatever Kafka does */
const CONNECTED_WITHIN_MS = 10_000;
const password = 'managed-local-only';
const containers = [];
const environment = { ...process.env };
let telephony;
let log = '';
let starts = 0;
let stopping = false;
let restarting;

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: environment,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args[0]}\n${result.error ?? ''}${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  return result.stdout.trim();
}
const docker = (...args) => run('docker', args);
function container(name, args) {
  containers.push(name);
  docker('run', '-d', '--name', name, '--memory', '1g', ...args);
}
/** the ports stay the same when a container restarts */
async function freePort() {
  const server = net.createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
async function until(label, check, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const value = check();
      if (value) return value;
    } catch {}
    await wait(200);
  }
  throw new Error(`${label}: not within ${timeout}ms`);
}

/** started again when it ends, as Docker does on UAT */
function startTelephony() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(root, 'apps/telephony'),
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  telephony = child;
  const start = ++starts;
  log += `--- start ${start}\n`;
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      log += chunk;
    });
  child.once('exit', () => {
    if (!stopping) restarting = setTimeout(startTelephony, 1000);
  });
}
/** what the last start of Telephony says about one of its parts */
function reached(part) {
  const last = log.slice(log.lastIndexOf('--- start '));
  const found = new RegExp(`\\[telephony\\] ${part} \\{ uptimeMs: (\\d+) \\}`).exec(last);
  return found ? { uptimeMs: Number(found[1]) } : undefined;
}
async function measured() {
  const connected = await until(
    'FreeSWITCH connected',
    () => reached('FreeSWITCH connected'),
    90_000,
  );
  const joined = await until(
    'Kafka commands joined',
    () => reached('Kafka commands joined'),
    90_000,
  );
  return { freeswitchMs: connected.uptimeMs, kafkaMs: joined.uptimeMs };
}
function cleanup() {
  stopping = true;
  clearTimeout(restarting);
  telephony?.kill('SIGKILL');
  writeFileSync(resolve(evidence, 'telephony.log'), log);
  for (const name of containers.splice(0).reverse())
    spawnSync('docker', ['rm', '-f', name], { timeout: 15_000, stdio: 'ignore' });
}
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
])
  process.once(signal, () => {
    cleanup();
    process.exit(code);
  });

try {
  const [postgresPort, eslPort, kafkaPort] = [await freePort(), await freePort(), await freePort()];
  container(`${prefix}-pg`, [
    '--tmpfs',
    '/var/lib/postgresql/data:rw,size=768m',
    '-p',
    `127.0.0.1:${postgresPort}:5432`,
    '-e',
    `POSTGRES_PASSWORD=${password}`,
    '-e',
    'POSTGRES_USER=dcontact',
    '-e',
    'POSTGRES_DB=telephony_start',
    images.postgres,
  ]);
  container(`${prefix}-fs`, [
    '-p',
    `127.0.0.1:${eslPort}:8021`,
    '-v',
    `${resolve(root, 'scripts/fixtures/transfer-freeswitch.xml')}:/etc/freeswitch/freeswitch.xml:ro`,
    images.freeswitch,
  ]);
  container(`${prefix}-kafka`, [
    '-p',
    `127.0.0.1:${kafkaPort}:${kafkaPort}`,
    images.redpanda,
    'redpanda',
    'start',
    '--mode=dev-container',
    '--smp=1',
    '--memory=512M',
    `--kafka-addr=0.0.0.0:${kafkaPort}`,
    `--advertise-kafka-addr=127.0.0.1:${kafkaPort}`,
  ]);
  await until('PostgreSQL', () =>
    docker('exec', `${prefix}-pg`, 'pg_isready', '-U', 'dcontact').includes('accepting'),
  );
  const broker = ['-X', `brokers=127.0.0.1:${kafkaPort}`];
  await until('Kafka', () =>
    docker(
      'exec',
      `${prefix}-kafka`,
      'rpk',
      'topic',
      'create',
      'dc.telephony.commands',
      'dc.telephony.events',
      ...broker,
    ),
  );
  const freeswitchUp = () =>
    docker('exec', `${prefix}-fs`, 'fs_cli', '-p', password, '-x', 'status').startsWith('UP');
  await until('FreeSWITCH', freeswitchUp);
  environment.DATABASE_URL = `postgresql://dcontact:${password}@127.0.0.1:${postgresPort}/telephony_start?schema=public`;
  environment.APPLICATION_DATABASE_URL = environment.DATABASE_URL.replace(
    `dcontact:${password}@`,
    'dcontact_app:dcontact_app@',
  );
  run('pnpm', ['db:migrate']);
  run('pnpm', ['db:rls']);
  Object.assign(environment, {
    KAFKA_BROKERS: `127.0.0.1:${kafkaPort}`,
    FREESWITCH_ESL_HOST: '127.0.0.1',
    FREESWITCH_ESL_PORT: String(eslPort),
    FREESWITCH_ESL_PASSWORD: password,
    TELEPHONY_MANAGED_VOICE_ENABLED: 'true',
    TELEPHONY_NODE_ID: prefix,
  });

  startTelephony();
  const result = { first: await measured() };

  telephony.kill('SIGKILL');
  await until('started again', () => starts === 2);
  result.afterKill = await measured();

  // #1123: without FreeSWITCH Telephony ends once, and the next one waits for it and then stays
  docker('stop', '-t', '1', `${prefix}-fs`);
  await until('ended with FreeSWITCH', () => starts > 2);
  await wait(15_000);
  docker('start', `${prefix}-fs`);
  await until('FreeSWITCH again', freeswitchUp);
  const up = Date.now();
  await until('connected again', () => reached('FreeSWITCH connected'), 90_000);
  const connectedAfterMs = Date.now() - up;
  await measured();
  const startsWhenBack = starts;
  await wait(40_000);
  result.afterFreeSwitchRestart = {
    connectedAfterMs,
    startsUntilBack: startsWhenBack - 2,
    startsLater: starts - startsWhenBack,
  };
  console.log(JSON.stringify(result, null, 2));
  writeFileSync(resolve(evidence, 'result.json'), JSON.stringify(result, null, 2));
  const { afterKill, afterFreeSwitchRestart } = result;
  // a wrong password is not waited for: Telephony says so and ends
  telephony.kill('SIGKILL');
  clearTimeout(restarting);
  environment.FREESWITCH_ESL_PASSWORD = 'wrong';
  const before = starts;
  await until('started with the wrong password', () => starts > before);
  await until('ended for the wrong password', () => log.includes('refused the ESL connection'));
  // otherwise nothing was tried: the old member was gone already
  if (afterKill.kafkaMs < CONNECTED_WITHIN_MS) throw new Error('Kafka let Telephony in at once');
  if (afterKill.freeswitchMs > CONNECTED_WITHIN_MS)
    throw new Error(`FreeSWITCH connected only after ${afterKill.freeswitchMs}ms`);
  if (
    afterFreeSwitchRestart.startsUntilBack !== 1 ||
    afterFreeSwitchRestart.connectedAfterMs > CONNECTED_WITHIN_MS
  )
    throw new Error('Telephony did not wait for FreeSWITCH');
  if (afterFreeSwitchRestart.startsLater) throw new Error('Telephony keeps restarting (#1123)');
  console.log(`TELEPHONY_START_ACCEPTANCE_PASS ${evidence}`);
} catch (error) {
  process.exitCode = 1;
  console.error(error);
  console.error(`TELEPHONY_START_ACCEPTANCE_FAIL evidence: ${evidence}`);
} finally {
  cleanup();
}
