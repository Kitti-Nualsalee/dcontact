#!/usr/bin/env node
/**
 * Puts a dev build of D-Phone on an Android phone connected by USB, against the dev stack on this Mac (#1108).
 *
 * The phone reaches the Mac through `adb reverse`, so it uses the same `localhost` addresses as the desktop app and
 * the Keycloak issuer in its tokens matches what the API expects. DEV ONLY: the APK accepts plain http on loopback.
 *
 *   node apps/dphone-mobile/scripts/dev-phone.mjs [--apk <path>] [--user agent1000@demo.local] [--serial <id>]
 *
 * env: DPHONE_API_PORT (3100), KEYCLOAK_PORT (8081), FREESWITCH_WS_PORT (5066), ANDROID_HOME
 * Audio (UDP) does not go through adb: the phone has to be on the same network as the Mac, and the dev FreeSWITCH
 * has to advertise the Mac's LAN address (see docs/dphone-mobile.md).
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};

const apk = argument('apk', join(app, 'D-Phone-dev-arm64.apk'));
const username = argument('user', 'agent1000@demo.local');
const ports = {
  api: process.env.DPHONE_API_PORT ?? '3100',
  keycloak: process.env.KEYCLOAK_PORT ?? '8081',
  sip: process.env.FREESWITCH_WS_PORT ?? '5066',
};
const sdk = process.env.ANDROID_HOME ?? join(homedir(), 'Library/Android/sdk');
const adbPath = join(sdk, 'platform-tools/adb');

function adb(...args) {
  const serial = argument('serial', undefined);
  return execFileSync(adbPath, [...(serial ? ['-s', serial] : []), ...args], {
    encoding: 'utf8',
  }).trim();
}

function fail(message) {
  console.error(`dev-phone: ${message}`);
  process.exit(1);
}

if (!existsSync(adbPath)) fail(`adb not found at ${adbPath}; set ANDROID_HOME`);
if (!existsSync(apk)) fail(`APK not found at ${apk}; build it first (docs/dphone-mobile.md)`);
if (!/^[^\s\p{C}]{1,128}$/u.test(username)) fail('--user must be a plain username');

const devices = execFileSync(adbPath, ['devices'], { encoding: 'utf8' })
  .split('\n')
  .slice(1)
  .map((line) => line.trim().split(/\s+/))
  .filter(([id, state]) => id && state);
const unauthorized = devices.filter(([, state]) => state === 'unauthorized');
if (unauthorized.length > 0)
  fail('the phone has not allowed USB debugging yet: accept the prompt on the phone and run again');
const ready = devices.filter(([, state]) => state === 'device');
if (ready.length === 0) fail('no phone found: connect it by USB with USB debugging on');
if (ready.length > 1 && !argument('serial', undefined))
  fail(`more than one device (${ready.map(([id]) => id).join(', ')}): pass --serial <id>`);

console.log(`installing ${apk}`);
adb('install', '-r', apk);
for (const port of Object.values(ports)) adb('reverse', `tcp:${port}`, `tcp:${port}`);
console.log(`phone localhost:${Object.values(ports).join('/')} now reach this Mac`);

const code = JSON.stringify({
  t: 'dphone-setup',
  v: 1,
  api: `http://localhost:${ports.api}`,
  iss: `http://localhost:${ports.keycloak}/realms/dcontact`,
  cid: 'dphone-mobile',
  u: username,
});
adb(
  'shell',
  'am',
  'start',
  '-a',
  'android.intent.action.VIEW',
  '-d',
  `'app.dcontact.dphone://setup?c=${encodeURIComponent(code)}'`,
  'app.dcontact.dphone',
);
console.log(`D-Phone opened with the setup for ${username}: confirm on the phone, then sign in`);
