/**
 * No secret of the Solo UAT may be an argument of a process (ps shows arguments to every account) or be printed.
 *
 * Runs the real infra/solo/bin/solo-uat.sh with generated test values. PATH holds only recorders: each one saves its
 * arguments, then runs the real tool or a fake (ssh runs the remote command here, inside a directory per VM).
 * A command without a recorder is "not found", so a new one cannot slip past the check.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const VOICE = '192.168.31.206';
const APP = '192.168.31.207';
const DATA = '192.168.31.208';
const operatorSubject = '11111111-2222-4333-8444-555555555555';

const PASS_THROUGH =
  'awk basename cat chmod cp cut dirname env find grep head mkdir mktemp mv node openssl rm sed seq sh stat tail tar tee touch tr'.split(
    ' ',
  );
const FAKE =
  'apt-get chgrp chown docker dpkg git id install psql scp shred sleep ssh sudo systemctl useradd'.split(
    ' ',
  );

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'solo-uat-secrets-')));
const bin = join(sandbox, 'bin');
const records = join(sandbox, 'records');
const soloEnv = join(sandbox, 'config', 'solo.env');
const operatorsEnv = join(sandbox, 'config', 'platform-operators.env');
let output = '';

const recorder = `#!/bin/sh
tool="\${0##*/}"
record="$(/usr/bin/mktemp "$RECORDS/XXXXXXXXXX")"
printf '%s\\0' "$tool" "$@" >"$record"
real="$(/bin/cat "$TOOLS/$tool" 2>/dev/null)"
case "$tool" in
  sed)
    # BSD sed needs an argument after -i
    if [ "$(/usr/bin/uname)" = Darwin ] && [ "$1" = -i ]; then shift; exec "$real" -i '' "$@"; fi ;;
  tar)
    # flags of the macOS tar that the operator machine uses; GNU tar in CI does not know them
    for argument in "$@"; do
      shift
      case "$argument" in --no-mac-metadata | --no-xattrs) ;; *) set -- "$@" "$argument" ;; esac
    done ;;
  ssh)
    for remote_command in "$@"; do host="$target"; target="$remote_command"; done
    host="\${host#*@}"
    case "$remote_command" in
      # host setup of NFS: needs root and reads no secret; its text is in the record above
      *exportfs* | *mount.nfs*) exit 0 ;;
    esac
    vm="$VMS/$host"
    /bin/mkdir -p "$vm/opt" "$vm/etc/asterisk" "$vm/etc/systemd/system" "$vm/tmp"
    rewritten="$(printf '%s' "$remote_command" | /usr/bin/sed -e "s#/opt/dcontact-solo#$vm/opt/dcontact-solo#g" \\
      -e "s#/etc/asterisk#$vm/etc/asterisk#g" -e "s#/etc/systemd/system#$vm/etc/systemd/system#g" \\
      -e "s#/var/lib/baresip-sim#$vm/var/lib/baresip-sim#g" -e "s#/tmp/solo-build#$vm/tmp/solo-build#g")"
    SOLO_FAKE_VM="$host" exec /bin/bash -c "$rewritten" ;;
  mktemp)
    # macOS ignores TMPDIR, so remember the path: the test checks that the script removed it
    created="$("$real" "$@")" || exit 1
    case "$SOLO_FAKE_VM" in '') printf '%s\n' "$created" >>"$TEMPORARY" ;; esac
    printf '%s\n' "$created"
    exit 0 ;;
  scp)
    for target in "$@"; do :; done
    host="\${target%%:*}"
    for argument in "$@"; do
      case "$argument" in /*) /bin/cp "$argument" "$VMS/\${host#*@}\${target#*:}" || exit 1 ;; esac
    done
    exit 0 ;;
  sudo)
    while [ "$#" -gt 0 ]; do
      case "$1" in -u) shift 2 ;; [A-Za-z_]*=*) export "$1"; shift ;; *) break ;; esac
    done
    exec "$@" ;;
  install)
    case " $* " in
      *' -d '*) for argument in "$@"; do case "$argument" in "$VMS"/*) /bin/mkdir -p "$argument" ;; esac; done ;;
      *) while [ "$#" -gt 2 ]; do shift; done; /bin/cp "$1" "$2" ;;
    esac
    exit 0 ;;
  docker)
    case "$1" in
      inspect) echo healthy ;;
      run)
        # what the container gets: --env-file, -e NAME=value, and -e NAME from the environment of docker
        exec /usr/bin/env FAKE_RECORD="$record" "$(/bin/cat "$TOOLS/node")" "$FAKE_DOCKER_RUN" "$@" ;;
    esac
    exit 0 ;;
  psql)
    # -c takes the SQL from the arguments and leaves stdin alone
    case " $* " in *' -c '*) ;; *) /bin/cat >"$SQL/\${record##*/}" ;; esac
    exit 0 ;;
  git)
    case "$*" in ls-files*) printf 'package.json\\0' ;; rev-parse*) echo 0123456789ab ;; esac
    exit 0 ;;
  shred) for argument in "$@"; do case "$argument" in "$VMS"/*) /bin/rm -f "$argument" ;; esac; done; exit 0 ;;
esac
[ -n "$real" ] || exit 0
exec "$real" "$@"
`;

const fakeDockerRun = `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const env = {};
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--env-file') {
    for (const line of readFileSync(args[index + 1], 'utf8').split('\\n')) {
      if (/^[A-Za-z_]\\w*=/.test(line)) env[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
    }
  }
  if (args[index] === '-e') {
    const [name, ...value] = args[index + 1].split('=');
    env[name] = value.length ? value.join('=') : process.env[name];
  }
}
const interactive = args.includes('-i');
const stdin = interactive ? readFileSync(0, 'utf8') : '';
writeFileSync(process.env.CONTAINERS + '/' + process.env.FAKE_RECORD.split('/').pop(), JSON.stringify({ args, env, stdin }));
if (interactive) console.log(JSON.stringify({ status: 'PASS', subject: '${operatorSubject}' }));
`;

const environment = {
  PATH: bin,
  HOME: sandbox,
  TMPDIR: join(sandbox, 'tmp'),
  SOLO_ENV: soloEnv,
  SOLO_SSH_USER: userInfo().username.replace(/[^A-Za-z0-9._-]/g, '') || 'tester',
  SOLO_SIM_TRUNK_IP: '192.168.31.50',
  RECORDS: records,
  TOOLS: join(sandbox, 'tools'),
  VMS: join(sandbox, 'vm'),
  SQL: join(sandbox, 'sql'),
  TEMPORARY: join(sandbox, 'temporary'),
  SOLO_FAKE_VM: '',
  CONTAINERS: join(sandbox, 'containers'),
  FAKE_DOCKER_RUN: join(sandbox, 'docker-run.mjs'),
};

function solo(...args) {
  const result = spawnSync('/bin/bash', [join(root, 'infra/solo/bin/solo-uat.sh'), ...args], {
    encoding: 'utf8',
    env: environment,
    timeout: 60_000,
  });
  output += result.stdout + result.stderr;
  return result;
}

function envFile(path) {
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => /^[A-Za-z0-9._-]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

function secretValues() {
  const secrets = new Map();
  for (const [name, value] of Object.entries(envFile(soloEnv))) {
    if (!/(PASSWORD|SECRET|TOKEN|KEY|DATABASE_URL)$/.test(name) || !value) continue;
    secrets.set(name, value);
  }
  for (const [name, value] of Object.entries(envFile(operatorsEnv))) {
    secrets.set(`operator ${name}`, value.replace(/ # pending$/, ''));
  }
  return secrets;
}

const commands = () =>
  readdirSync(records).map((name) => ({
    name,
    argv: readFileSync(join(records, name), 'utf8').split('\0').slice(0, -1),
  }));
const containers = () =>
  readdirSync(environment.CONTAINERS).map((name) =>
    JSON.parse(readFileSync(join(environment.CONTAINERS, name), 'utf8')),
  );

/** Names only: a failure must not print the value either */
function leaks(text) {
  return [...secretValues()].filter(([, value]) => text.includes(value)).map(([name]) => name);
}

function assertNoSecretInArguments() {
  const found = commands().flatMap(({ argv }) =>
    leaks(argv.join('\0')).map((name) => `${argv[0]}: ${name}`),
  );
  assert.deepEqual([...new Set(found)], []);
}

before(() => {
  for (const path of [bin, records, 'tmp', 'tools', 'vm', 'sql', 'containers', 'config']) {
    mkdirSync(resolve(sandbox, path), { recursive: true });
  }
  const script = join(sandbox, 'recorder.sh');
  writeFileSync(script, recorder);
  chmodSync(script, 0o755);
  writeFileSync(environment.FAKE_DOCKER_RUN, fakeDockerRun);
  for (const tool of [...PASS_THROUGH, ...FAKE]) symlinkSync(script, join(bin, tool));
  for (const tool of PASS_THROUGH) {
    const path =
      tool === 'node'
        ? process.execPath
        : execFileSync('/bin/sh', ['-c', `command -v ${tool}`], {
            encoding: 'utf8',
            // the system tools: a wrapper earlier in PATH could call the recorder again
            env: { PATH: '/usr/bin:/bin' },
          }).trim();
    writeFileSync(join(environment.TOOLS, tool), path);
  }

  const created = solo('init-env');
  assert.equal(created.status, 0, created.stderr);
  // everything optional on, so every branch that handles a secret runs; quotes check the psql escaping
  writeFileSync(
    soloEnv,
    readFileSync(soloEnv, 'utf8').replace(
      /^SOLO_KAMAILIO_DB_PASSWORD=.*$/m,
      "SOLO_KAMAILIO_DB_PASSWORD=quote'back\\slash-test",
    ) +
      [
        'COMPOSE_PROFILES=platform,line-tunnel,qm',
        'CLOUDFLARE_TUNNEL_TOKEN=test-tunnel-token-0123456789',
        'SIP_TURN_SECRET=test-turn-secret-0123456789',
        'SOLO_SESSION_RENEWAL=on',
        '',
      ].join('\n'),
  );
  for (const args of [
    ['build'],
    ['data', '--reset'],
    ['app'],
    ['voice'],
    ['sim-carrier'],
    ['sim-softphones'],
    ['platform-operator', 'test-operator', 'operator@example.test'],
    ['click-to-call', 'on', '48'],
    ['click-to-call', 'status'],
    ['status'],
  ]) {
    const result = solo(...args);
    assert.equal(result.status, 0, `solo-uat.sh ${args[0]} failed (${result.status})`);
    assert.doesNotMatch(result.stderr, /not found/, `solo-uat.sh ${args[0]}: missing recorder`);
  }
});

after(() => rmSync(sandbox, { recursive: true, force: true }));

test('the recorders see the commands on the operator machine and on the VMs', () => {
  const tools = new Set(commands().map(({ argv }) => argv[0]));
  for (const tool of ['ssh', 'scp', 'awk', 'sed', 'docker', 'psql', 'sudo', 'tar']) {
    assert.ok(tools.has(tool), `${tool} was not recorded`);
  }
  assert.ok(secretValues().size > 20);
});

test('no secret is an argument of any command', assertNoSecretInArguments);

test('no secret is printed', () => {
  assert.deepEqual(leaks(output), []);
});

test('the ops container still gets the values it uses', () => {
  const expected = envFile(soloEnv);
  const ops = containers().filter(({ args }) => args.includes('--env-file'));
  assert.equal(ops.length, 6);
  for (const { env } of ops) {
    assert.ok(env.DCONTACT_LINK_DATABASE_URL === expected.DATABASE_URL);
    assert.ok(env.DCONTACT_LINK_ADMIN_PASSWORD === expected.SOLO_ADMIN_PASSWORD);
    assert.ok(env.DCONTACT_LINK_AGENT_PASSWORD === expected.SOLO_AGENT_PASSWORD);
    assert.equal(env.SOLO_API_ORIGIN, 'http://api:3000');
  }
  const migrate = ops.map(({ args }) => args.at(-1)).find((command) => /db:migrate/.test(command));
  for (const script of ['db:migrate', 'db:rls']) {
    assert.ok(
      migrate.includes(`node infra/solo/app/prisma-without-argv-secret.mjs pnpm ${script}`),
    );
  }
});

test('the platform operator gets the admin login from the environment and the password on stdin', () => {
  const expected = envFile(soloEnv);
  const [operator] = containers().filter(({ args }) => args.includes('-i'));
  assert.equal(operator.env.KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME, 'solo-admin');
  assert.ok(
    operator.env.KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD === expected.KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD,
  );
  assert.ok(operator.stdin === envFile(operatorsEnv)['test-operator'], 'pending mark not removed');
  assert.equal(expected.SOLO_PLATFORM_OPERATOR_ALLOWLIST, operatorSubject);
});

test('psql gets every role password on stdin', () => {
  const expected = envFile(soloEnv);
  const sql = readdirSync(environment.SQL).map((name) =>
    readFileSync(join(environment.SQL, name), 'utf8'),
  );
  for (const name of [
    'SOLO_DB_OWNER_PASSWORD',
    'SOLO_DB_APP_PASSWORD',
    'SOLO_DB_PLATFORM_PASSWORD',
    'SOLO_DB_PROVISIONER_PASSWORD',
    'SOLO_KEYCLOAK_DB_PASSWORD',
    'SOLO_VOICE_EDGE_OWNER_PASSWORD',
  ]) {
    assert.ok(
      sql.some(
        (text) =>
          text.startsWith(`\\set password '${expected[name]}'\n`) && /ALTER ROLE/.test(text),
      ),
      name,
    );
  }
  assert.ok(
    sql.some(
      (text) =>
        text.startsWith("\\set kamailio_password 'quote''back\\\\slash-test'\n") &&
        /ALTER ROLE kamailio_ro/.test(text),
    ),
  );
  assert.ok(
    sql.some(
      (text) =>
        text.startsWith(
          `\\set platform_password '${expected.SOLO_VOICE_EDGE_PLATFORM_PASSWORD}'\n`,
        ) && /ALTER ROLE voice_edge_platform/.test(text),
    ),
  );
});

test('rendered files hold the secrets, with no copy left behind', () => {
  const expected = envFile(soloEnv);
  const vm = (host, path) => join(environment.VMS, host, path);
  const pjsip = readFileSync(vm(DATA, 'etc/asterisk/pjsip.conf'), 'utf8');
  assert.ok(pjsip.includes(`password=${expected.SOLO_SIM_CARRIER_PASSWORD}`));
  assert.doesNotMatch(pjsip, /@[A-Z_]+@/);
  assert.equal(existsSync(vm(DATA, 'opt/dcontact-solo/data/solo.env')), false);
  for (const path of [
    soloEnv,
    operatorsEnv,
    vm(APP, 'opt/dcontact-solo/app/solo.env'),
    vm(VOICE, 'opt/dcontact-solo/voice/.env'),
  ]) {
    assert.equal(statSync(path).mode & 0o777, 0o600, path);
  }
  const temporary = readFileSync(environment.TEMPORARY, 'utf8').trim().split('\n');
  assert.ok(temporary.length > 5);
  assert.deepEqual(
    temporary.filter((path) => existsSync(path)),
    [],
  );
});

test('the FreeSWITCH entrypoint and healthcheck keep passwords out of arguments', () => {
  const conf = join(sandbox, 'freeswitch-etc');
  const source = join(sandbox, 'solo-freeswitch');
  mkdirSync(conf);
  mkdirSync(source);
  cpSync(join(root, 'infra/freeswitch/conf'), join(source, 'base'), { recursive: true });
  cpSync(join(root, 'infra/solo/voice/freeswitch/overrides'), join(source, 'overrides'), {
    recursive: true,
  });
  const script = join(sandbox, 'entrypoint.sh');
  writeFileSync(
    script,
    readFileSync(join(root, 'infra/solo/voice/freeswitch/entrypoint.sh'), 'utf8')
      .replaceAll('/etc/freeswitch', conf)
      .replaceAll('/solo-freeswitch', source)
      .replace('/docker-entrypoint.sh', 'true'),
  );
  const values = envFile(soloEnv);
  const result = spawnSync('/bin/sh', [script], {
    encoding: 'utf8',
    env: {
      ...environment,
      SOLO_VOICE_IP: VOICE,
      SOLO_APP_IP: APP,
      TELEPHONY_NODE_ID: values.TELEPHONY_NODE_ID,
      FREESWITCH_ESL_PASSWORD: values.FREESWITCH_ESL_PASSWORD,
      FREESWITCH_DIRECTORY_PASSWORD: values.FREESWITCH_DIRECTORY_PASSWORD,
    },
  });
  // `exec true` has no recorder; the shell reports 127 for it and everything before it has run
  assert.ok([0, 127].includes(result.status), `entrypoint failed (${result.status})`);
  assert.deepEqual(leaks(result.stdout + result.stderr), []);
  assertNoSecretInArguments();

  const socket = readFileSync(join(conf, 'autoload_configs/event_socket.conf.xml'), 'utf8');
  assert.ok(socket.includes(values.FREESWITCH_ESL_PASSWORD));
  const client = join(conf, '.fs_cli_conf');
  assert.ok(
    readFileSync(client, 'utf8').includes(`password => ${values.FREESWITCH_ESL_PASSWORD}\n`),
  );
  assert.equal(statSync(client).mode & 0o777, 0o600);
  assert.equal(existsSync(join(conf, '.secrets.sed')), false);

  const compose = readFileSync(join(root, 'infra/solo/voice/docker-compose.yml'), 'utf8');
  assert.doesNotMatch(compose, /^\s*test:.*fs_cli.*\s-p\b/m);
});

test('no compose command or healthcheck takes a secret as an argument', () => {
  for (const file of ['app', 'voice']) {
    const compose = readFileSync(join(root, `infra/solo/${file}/docker-compose.yml`), 'utf8');
    const lines = compose.split('\n');
    let indent = -1;
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      const depth = line.search(/\S/);
      if (depth <= indent) indent = -1;
      if (indent < 0 && /^\s*(command|entrypoint|test):/.test(line)) indent = depth;
      if (indent >= 0 && !line.trim().startsWith('#')) {
        assert.doesNotMatch(
          line,
          /\$\{?\w*(PASSWORD|SECRET|TOKEN|KEY|DATABASE_URL)/,
          `${file}:${index + 1}`,
        );
      }
    }
  }
});

test('the Prisma wrapper gives the password to the schema engine through the environment only', () => {
  const engine = join(sandbox, 'engine.sh');
  const prisma = join(sandbox, 'prisma.sh');
  writeFileSync(engine, '#!/bin/sh\nprintf "engine %s %s\\n" "$DATABASE_URL" "$*"\nexit 3\n');
  // what `prisma migrate deploy` does: the probe with the URL as an argument, then the engine itself
  writeFileSync(
    prisma,
    `#!/bin/sh
set -e
echo "cli $DATABASE_URL"
"$PRISMA_SCHEMA_ENGINE_BINARY" cli --datasource "$DATABASE_URL" can-connect-to-database
"$PRISMA_SCHEMA_ENGINE_BINARY" cli --datasource "$DATABASE_URL" drop-database 2>/dev/null && exit 9
exec "$PRISMA_SCHEMA_ENGINE_BINARY" -d schema.prisma
`,
  );
  chmodSync(engine, 0o755);
  chmodSync(prisma, 0o755);
  const url = 'postgresql://dcontact:test-only-password@192.0.2.1:5432/dcontact?schema=public';
  const result = spawnSync(
    process.execPath,
    [join(root, 'infra/solo/app/prisma-without-argv-secret.mjs'), prisma],
    {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', DATABASE_URL: url, SOLO_PRISMA_SCHEMA_ENGINE: engine },
    },
  );
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'cli postgresql://dcontact@192.0.2.1:5432/dcontact?schema=public',
    `engine ${url} -d schema.prisma`,
  ]);
});
