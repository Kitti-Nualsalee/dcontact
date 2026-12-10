import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const param = (xml, name) => xml.match(new RegExp(`<param name="${name}" value="([^"]*)"`))?.[1];

test('#667: a synthetic inbound waits for the Router without bridging in a race with the local dialplan', () => {
  const dialplan = read('infra/uat/e1-freeswitch/conf/dialplan/default.xml');
  const extensions = [...dialplan.matchAll(/<extension name="([^"]+)">([\s\S]*?)<\/extension>/g)];
  const inbound = extensions[0];
  assert.equal(extensions.length, 3);
  assert.equal(inbound?.[1], 'e1-synthetic-router-inbound');
  assert.match(
    inbound[2],
    /^\s*<condition field="caller_id_number" expression="\^1102\$"\/>\s*<condition field="destination_number" expression="\^1101\$">\s*(?:<action\b[^>]*\/>\s*){3}<\/condition>\s*$/,
  );
  assert.deepEqual(
    [...inbound[2].matchAll(/<condition field="([^"]+)" expression="([^"]+)"/g)].map((match) => [
      match[1],
      match[2],
    ]),
    [
      ['caller_id_number', '^1102$'],
      ['destination_number', '^1101$'],
    ],
  );
  assert.deepEqual(
    [...inbound[2].matchAll(/application="([^"]+)"/g)].map((match) => match[1]),
    ['set', 'set', 'park'],
  );
  assert.match(inbound[2], /data="domain_name=\$\$\{domain\}"/);
  assert.match(inbound[2], /data="park_timeout=30:NORMAL_TEMPORARY_FAILURE"/);
  assert.doesNotMatch(inbound[0], /continue="true"|break="never"|anti-action/);
  assert.equal(extensions[1]?.[1], 'e1-local-extensions');
  assert.match(
    extensions[1][2],
    /<condition field="destination_number" expression="\^\(1\[0-9\]\{3\}\)\$">/,
  );
  assert.match(extensions[1][2], /application="export" data="dialed_extension=\$1"/);
  assert.match(
    extensions[1][2],
    /application="bridge" data="user\/\$\{dialed_extension\}@\$\$\{domain\}"/,
  );
  assert.equal(extensions[2]?.[1], 'e1-deny-external-outbound');
  assert.match(extensions[2][2], /<condition field="destination_number" expression="\.\+">/);
  assert.match(extensions[2][2], /application="hangup" data="CALL_REJECTED"/);
});

test('#657: the UAT WSS proxy does not make FreeSWITCH advertise media as a Docker IP', () => {
  const profile = read('infra/uat/e1-freeswitch/conf/sip_profiles/internal.xml');
  assert.equal(param(profile, 'local-network-acl'), 'none');
  assert.equal(param(profile, 'ext-rtp-ip'), '$${external_rtp_ip}');
  assert.equal(param(profile, 'auth-calls'), 'true');
  assert.equal(param(profile, 'apply-candidate-acl'), 'dcontact_webrtc_candidates');
  assert.match(read('infra/uat/e1-freeswitch/conf/vars.xml'), /external_rtp_ip=192\.168\.102\.112/);
  assert.match(read('infra/uat/docker-compose.uat.yml'), /internal:\s*\n\s*internal: true/);
});

test('#562: the simulated pstn-sim trunk accepts calls only from the ACL on 5080 and accepts no register', () => {
  const profile = read('infra/freeswitch/conf/sip_profiles/pstn-sim.xml');
  assert.equal(param(profile, 'sip-port'), '5080');
  assert.equal(param(profile, 'context'), 'pstn');
  assert.equal(param(profile, 'auth-calls'), 'true');
  assert.equal(param(profile, 'apply-inbound-acl'), 'dcontact_pstn_sim');
  assert.equal(param(profile, 'disable-register'), 'true');
  assert.equal(param(profile, 'accept-blind-auth'), 'false');
  assert.equal(param(profile, 'ws-binding'), undefined);

  const acl = read('infra/freeswitch/conf/autoload_configs/acl.conf.xml');
  const list = acl.match(/<list name="dcontact_pstn_sim" default="deny">([\s\S]*?)<\/list>/)?.[1];
  assert.ok(list, 'the ACL dcontact_pstn_sim with default deny must exist');
  assert.match(list, /type="deny" cidr="172\.17\.0\.1\/32"/);
  assert.doesNotMatch(list, /0\.0\.0\.0\/0|default="allow"/);
});

test('#562/#977/#1112: the pstn context parks calls from Kamailio on 2000-2009 and Phone numbers 3000-3999, calls without a header only on 2000/2001, with no bridge', () => {
  const dialplan = read('infra/freeswitch/conf/dialplan/pstn.xml');
  const context = dialplan.match(/<context name="pstn">([\s\S]*?)<\/context>/)?.[1];
  assert.ok(context);
  const expressions = [...context.matchAll(/expression="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(expressions, [
    '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$',
    '^200[0-9]$',
    '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$',
    '^3[0-9]{3}$',
    '^200[01]$',
  ]);
  const applications = [...context.matchAll(/application="([^"]+)"/g)].map((match) => match[1]);
  // ring_ready only sends 180 Ringing (the caller hears ringback while queued); it neither answers nor bridges
  assert.deepEqual(applications, [
    'set',
    'unset',
    'ring_ready',
    'park',
    'set',
    'unset',
    'set',
    'set',
    'ring_ready',
    'park',
    'set',
    'ring_ready',
    'park',
  ]);
});

test('#1112: a call to a Phone number is marked for Telephony and parked no longer than the ring time allows', () => {
  const dialplan = read('infra/freeswitch/conf/dialplan/pstn.xml');
  const phone = dialplan.match(
    /<extension name="dcontact-phone-inbound">([\s\S]*?)<\/extension>/,
  )?.[1];
  assert.ok(phone, 'an extension for Phone numbers must exist');
  assert.match(phone, /data="dcontact_phone_inbound=true"/);
  assert.match(phone, /data="park_timeout=60"/);
  assert.match(phone, /application="unset" data="sip_h_X-DContact-Domain"/);
  assert.doesNotMatch(phone, /bridge/);
});

test('#923: a call from Kamailio uses the tenant domain from X-DContact-Domain and removes the header before parking', () => {
  const dialplan = read('infra/freeswitch/conf/dialplan/pstn.xml');
  const edge = dialplan.match(
    /<extension name="dcontact-inbound-voice-edge">([\s\S]*?)<\/extension>/,
  )?.[1];
  assert.ok(edge, 'an extension for calls through Kamailio must exist');
  assert.match(edge, /<condition field="\$\{sip_h_X-DContact-Domain\}"/);
  assert.match(edge, /data="domain_name=\$\{sip_h_X-DContact-Domain\}"/);
  assert.match(edge, /application="unset" data="sip_h_X-DContact-Domain"/);
  assert.ok(
    dialplan.indexOf('dcontact-inbound-voice-edge') < dialplan.indexOf('"dcontact-inbound-voice"'),
    'the Kamailio extension must come before the existing extension that uses the default domain',
  );
});

test('#562: the simulated trunk port is not published to the host', () => {
  const compose = read('infra/docker/docker-compose.dev.yml');
  const freeswitch = compose.slice(compose.indexOf('  freeswitch:'));
  assert.doesNotMatch(freeswitch.slice(0, freeswitch.indexOf('volumes:')), /5080/);
});

test('E1.10/#562: there is no static SIP user or dev password in the FreeSWITCH config and the SIPp fixtures', () => {
  assert.doesNotMatch(read('infra/freeswitch/conf/directory/default.xml'), /<user\b/);
  const files = [
    ...readdirSync(resolve(root, 'infra/freeswitch/conf'), { recursive: true })
      .filter((file) => file.endsWith('.xml'))
      .map((file) => `infra/freeswitch/conf/${file}`),
    ...readdirSync(resolve(root, 'scripts/fixtures'))
      .filter((file) => file.endsWith('-uac.xml'))
      .map((file) => `scripts/fixtures/${file}`),
  ];
  assert.ok(files.length > 5);
  for (const file of files) {
    const content = read(file);
    assert.doesNotMatch(content, /DContactDev1|default_password/, file);
    assert.doesNotMatch(content, /\[authentication /, file);
  }
});

test('#1112: on Solo only Kamailio may hand calls to pstn-sim, and Kamailio drops a tenant header from outside', () => {
  // a forged X-DContact-Domain picks the tenant, and for a Phone number (3000-3999) a single employee's phone
  const acl = read('infra/solo/voice/freeswitch/overrides/autoload_configs/acl.conf.xml');
  const list = acl.match(/<list name="dcontact_pstn_sim" default="deny">([\s\S]*?)<\/list>/)?.[1];
  assert.ok(list, 'the Solo ACL dcontact_pstn_sim with default deny must exist');
  const nodes = [...list.matchAll(/<node type="(allow|deny)" cidr="([^"]+)"\/>/g)].map(
    (match) => `${match[1]} ${match[2]}`,
  );
  assert.deepEqual(nodes, ['allow __SOLO_VOICE_IP__/32']);

  const kamailio = read('infra/voice-edge/kamailio/kamailio.cfg');
  const fromTrunk = kamailio.match(/route\[FROM_TRUNK\] \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(fromTrunk, 'route FROM_TRUNK must exist');
  const removed = fromTrunk.indexOf('remove_hf_re("^X-DContact-");');
  const added = fromTrunk.indexOf('append_hf("X-DContact-Domain:');
  assert.ok(
    removed >= 0 && added > removed,
    'the header from outside is removed before Kamailio adds its own',
  );
});

test('#1112: a Phone line device lands in a dialplan context that does not exist, so it cannot place calls', () => {
  // mod_dialplan_xml falls back to `global` when a context is missing, so neither may exist
  const contexts = [
    'infra/freeswitch/conf/dialplan/default.xml',
    'infra/freeswitch/conf/dialplan/pstn.xml',
    'infra/freeswitch/conf/dialplan/test-customer.xml',
    'infra/uat/e1-freeswitch/conf/dialplan/default.xml',
  ].flatMap((file) =>
    [...read(file).matchAll(/<context name="([^"]+)"/g)].map((match) => match[1]),
  );
  assert.ok(contexts.length > 0);
  assert.ok(!contexts.includes('dcontact-phone-line'));
  assert.ok(!contexts.includes('global'));
  const source = read('apps/api/src/phone-line-credentials.ts');
  assert.match(source, /PHONE_LINE_CONTEXT = 'dcontact-phone-line'/);
});
