// #1267 call transfer against real FreeSWITCH: Telephony as it runs in main.ts, over real SIP and RTP
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const prefix = `transfer-${randomUUID().slice(0, 8)}`;
const evidence = mkdtempSync(resolve(tmpdir(), `${prefix}-`));
// FreeSWITCH writes the recordings here with its own user
chmodSync(evidence, 0o777);
const network = `${prefix}-net`;
const containers = [];
const images = {
  postgres: 'postgres@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea',
  freeswitch:
    'safarov/freeswitch@sha256:f156e01a96d48944078ed7f0e24304be63ea15f6466cf607a0aeb6cb47761da7',
};
// `restart`: Telephony is killed while a phone rings. Without it: the transfers
const suite = process.argv[2] === 'restart' ? 'restart' : 'transfer';
const restartCases = [
  'answered-while-telephony-was-gone',
  'answered-and-expired-while-telephony-was-gone',
  'killed-while-ringing-frees-the-agent',
  'customer-left-while-telephony-was-gone',
  'consult-answered-while-telephony-was-gone',
  'customer-hangs-up-after-a-restart',
  'hangup-lost-while-telephony-was-gone',
];
const transferCases = [
  'second-agent-takes-the-same-customer',
  'first-agent-leaves-before-the-hold',
  'first-agent-leaves-during-the-hold',
  'customer-leaves-while-waiting',
  'lost-answer-hands-on-once',
  'unreadable-customer-goes-back-to-the-agent',
  'unclosed-recording-goes-back-to-the-agent',
  'customer-without-sound-is-kept',
  'second-agent-is-asked-then-takes-the-customer',
  'first-agent-goes-back-to-the-customer',
  'nobody-answers-the-consult',
  'first-agent-leaves-during-the-consult',
  'first-agent-leaves-while-it-rings',
  'customer-leaves-during-the-consult',
  'second-agent-is-gone-at-the-handover',
  'lost-answer-hands-over-once',
  'unregistered-phone-is-passed-over',
  'unregistered-second-agent-gives-the-customer-back',
];
const requiredCases = suite === 'restart' ? restartCases : transferCases;
const environment = { ...process.env, NODE_OPTIONS: '--max-old-space-size=768' };
let runner;
let cleaned = false;

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: environment,
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args.join(' ')}\n${result.error ?? ''}\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  return result.stdout.trim();
}
const docker = (...args) => run('docker', args);
async function ready(check, label) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      if (check()) return;
    } catch {}
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${label} was not ready within 60s`);
}
function container(name, args) {
  containers.push(name);
  const limits = ['--memory', '768m', '--cpus', '1', '--pids-limit', '128'];
  docker('run', '-d', '--name', name, '--network', network, ...limits, ...args);
}
const mapped = (name, port) =>
  Number(/^127\.0\.0\.1:(\d+)$/.exec(docker('port', name, `${port}/tcp`))[1]);
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (runner?.exitCode === null) {
    try {
      process.kill(-runner.pid, 'SIGKILL');
    } catch {}
  }
  for (const name of containers.toReversed()) {
    const log = spawnSync('docker', ['logs', name], {
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024,
    });
    writeFileSync(resolve(evidence, `${name}.log`), `${log.stdout ?? ''}${log.stderr ?? ''}`);
    spawnSync('docker', ['rm', '-f', name], { timeout: 15000, stdio: 'ignore' });
  }
  spawnSync('docker', ['network', 'rm', network], { timeout: 15000, stdio: 'ignore' });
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
  for (const image of Object.values(images)) docker('image', 'inspect', image);
  docker('network', 'create', network);
  const postgres = `${prefix}-pg`;
  const freeswitch = `${prefix}-fs`;
  container(postgres, [
    '--tmpfs',
    '/var/lib/postgresql/data:rw,size=768m',
    '-p',
    '127.0.0.1::5432',
    '-e',
    'POSTGRES_PASSWORD=managed-local-only',
    '-e',
    'POSTGRES_USER=dcontact',
    '-e',
    'POSTGRES_DB=dcontact_transfer_acceptance',
    images.postgres,
  ]);
  await ready(
    () => docker('exec', postgres, 'pg_isready', '-U', 'dcontact').includes('accepting'),
    'PostgreSQL',
  );
  environment.DATABASE_URL = `postgresql://dcontact:managed-local-only@127.0.0.1:${mapped(postgres, 5432)}/dcontact_transfer_acceptance?schema=public`;
  environment.APPLICATION_DATABASE_URL = environment.DATABASE_URL.replace(
    'dcontact:managed-local-only@',
    'dcontact_app:dcontact_app@',
  );
  run('pnpm', ['db:migrate']);
  run('pnpm', ['db:rls']);
  container(freeswitch, [
    '-p',
    '127.0.0.1::8021',
    '-v',
    `${resolve(root, 'scripts/fixtures/transfer-freeswitch.xml')}:/etc/freeswitch/freeswitch.xml:ro`,
    '-v',
    `${evidence}:/evidence`,
    images.freeswitch,
  ]);
  const cli = (command) =>
    docker('exec', freeswitch, 'fs_cli', '-p', 'managed-local-only', '-x', command);
  await ready(() => /managed\s+profile[^\n]*RUNNING/.test(cli('sofia status')), 'FreeSWITCH');
  docker(
    'exec',
    '-d',
    freeswitch,
    'sh',
    '-c',
    'fs_cli -p managed-local-only -l debug </dev/null >/evidence/freeswitch.log 2>&1',
  );
  environment.TRANSFER_SUITE = suite;
  environment.TRANSFER_EVIDENCE = evidence;
  environment.TRANSFER_ESL_PORT = String(mapped(freeswitch, 8021));
  environment.TRANSFER_SIP_IP = cli('global_getvar local_ip_v4');
  console.log(`evidence: ${evidence}`);
  runner = spawn(
    'pnpm',
    ['--filter', '@d-contact/router', 'exec', 'tsx', 'scripts/transfer-runner.mts'],
    { cwd: root, env: environment, stdio: 'inherit', detached: true },
  );
  const timeout = setTimeout(() => {
    try {
      process.kill(-runner.pid, 'SIGTERM');
    } catch {}
  }, 480000);
  const code = await new Promise((done, reject) => {
    runner.once('error', reject);
    runner.once('exit', done);
  });
  clearTimeout(timeout);
  if (code !== 0) throw new Error(`transfer acceptance runner exit ${code}`);
  const result = JSON.parse(readFileSync(resolve(evidence, 'result.json'), 'utf8'));
  if (requiredCases.some((name) => result.filter((item) => item.name === name).length !== 1))
    throw new Error('the runner did not give complete evidence');
  console.log(`TRANSFER_ACCEPTANCE_PASS ${evidence}`);
} catch (error) {
  process.exitCode = 1;
  console.error(error);
  console.error(`TRANSFER_ACCEPTANCE_FAIL evidence: ${evidence}`);
} finally {
  cleanup();
}
