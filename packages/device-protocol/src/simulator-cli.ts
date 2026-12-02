#!/usr/bin/env node
/**
 * Device simulator CLI (ADR-039). Connects to a Device Hub as a `simulator` device and prints what happens.
 *
 *   DEVICE_ACCESS_TOKEN=<agent access token> pnpm --filter @d-contact/device-protocol simulate \
 *     --url ws://localhost:3000/api/v1/voice-devices/socket [--device-id <uuid>] [--label <text>] [--sip REGISTERED]
 *
 * Keys on stdin: r = ring, a = answer locally, h = hang up locally, q = quit.
 * The Hub accepts simulators only outside production with DEVICE_HUB_SIMULATOR=on.
 */
import { DEVICE_SIP_STATES, type DeviceSipState } from './protocol.js';
import { DeviceSimulator, isTerminalClose } from './simulator.js';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const url = option('url') ?? 'ws://localhost:3000/api/v1/voice-devices/socket';
const token = process.env.DEVICE_ACCESS_TOKEN;
if (!token) {
  console.error('DEVICE_ACCESS_TOKEN is required');
  process.exit(2);
}
const sip = option('sip') ?? 'UNREGISTERED';
if (!(DEVICE_SIP_STATES as readonly string[]).includes(sip)) {
  console.error(`--sip must be one of ${DEVICE_SIP_STATES.join(', ')}`);
  process.exit(2);
}

const simulator = new DeviceSimulator({
  url,
  accessToken: () => process.env.DEVICE_ACCESS_TOKEN ?? token,
  deviceId: option('device-id'),
  label: option('label') ?? 'Device simulator',
  sip: sip as DeviceSipState,
  onEvent: (event) => {
    // a SIP credential is a secret: print only that one arrived
    const printable = event.type === 'credentials' ? { type: 'credentials' } : event;
    console.log(JSON.stringify({ at: new Date().toISOString(), ...printable }));
    if (event.type === 'closed') process.exit(isTerminalClose(event.code) ? 1 : 0);
  },
});

simulator.connect().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (data) => {
  const key = data.toString();
  if (key === 'r') simulator.ring();
  else if (key === 'a') simulator.answerLocally();
  else if (key === 'h') simulator.hangUpLocally();
  else if (key === 'q' || key === '\u0003') void simulator.close().then(() => process.exit(0));
  console.log(JSON.stringify({ status: simulator.current() }));
});
