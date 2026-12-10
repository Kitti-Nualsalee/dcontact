/**
 * #1112 Phone step 3 (ADR-040, option B chosen by the owner on 10 December 2026): the Phone line of a D-Phone.
 *
 * - a D-Phone of a user with `phone.use` in a tenant with `module_phone` gets a SIP identity of its own while it is
 *   not attached to a work-session lease, so a Phone number rings with Workspace closed and for users who are not
 *   Agents
 * - the identity is `p` + the device id without dashes, never the extension: the extension stays the lease-bound
 *   identity of customer work (E1.10), so a Phone line device is never offered a customer call
 * - the directory accepts the identity only while its device is connected to the Device Hub, not revoked and not
 *   attached to a lease (then the device registers the lease identity instead)
 * - a Phone call rings `user/phone-<extension>` alone: a call-only directory entry whose dial string forks, in one
 *   level, to the lease identity's registration and to every live Phone line device. FreeSWITCH calls only the first
 *   element of a fork nested inside another `user/` fork, so Telephony must not add a second target
 * - one telephony node per tenant: the directory looks only at credentials of the node that asks
 * - a Phone line device lands in a dialplan context that does not exist: it can answer calls, never place them
 */
import type { Prisma } from '@d-contact/db';
import { phoneEnabled } from './phone-api.js';

export const PHONE_LINE_USERNAME = /^p[0-9a-f]{32}$/;
/** the call-only directory entry that rings every live Phone line device of a user */
export const PHONE_LINE_TARGET = /^phone-([A-Za-z0-9_.-]{1,64})$/;
/** the dialplan context of a Phone line device: none exists, so a call it places has nowhere to go */
export const PHONE_LINE_CONTEXT = 'dcontact-phone-line';
/** a device that has not reported to the Hub for this long is gone, even if its socket was never closed */
export const PHONE_LINE_LIVE_MS = 60_000;

export function phoneLineUsername(deviceId: string): string {
  return `p${deviceId.replaceAll('-', '').toLowerCase()}`;
}

type Tx = Prisma.TransactionClient;

export async function tenantHasPhone(tx: Tx, tenantId: string): Promise<boolean> {
  const binding = await tx.tenantPlanBinding.findUnique({
    where: { tenantId },
    select: { entitlements: true },
  });
  return phoneEnabled(binding?.entitlements);
}

/** the user's devices that may ring as a Phone line now (connected, recently seen, not revoked, not on a lease) */
export async function livePhoneLineDevices(
  tx: Tx,
  input: {
    tenantId: string;
    userId: string;
    telephonyNodeId: string;
    sipDomain: string;
    now: Date;
  },
): Promise<{ deviceId: string; sipUsername: string; dtmfInfo: boolean }[]> {
  const credentials = await tx.phoneLineCredential.findMany({
    where: {
      tenantId: input.tenantId,
      userId: input.userId,
      sipDomain: input.sipDomain,
      telephonyNodeId: input.telephonyNodeId,
      revokedAt: null,
    },
    select: { deviceId: true, sipUsername: true },
  });
  if (credentials.length === 0) return [];
  const devices = await tx.agentVoiceDevice.findMany({
    where: {
      tenantId: input.tenantId,
      userId: input.userId,
      id: { in: credentials.map((credential) => credential.deviceId) },
      revokedAt: null,
      connectionId: { not: null },
      lastSeenAt: { gte: new Date(input.now.getTime() - PHONE_LINE_LIVE_MS) },
    },
    select: { id: true, capabilities: true },
  });
  if (devices.length === 0) return [];
  const onLease = new Set(
    (
      await tx.agentWorkSessionLease.findMany({
        where: {
          tenantId: input.tenantId,
          userId: input.userId,
          releasedAt: null,
          voiceDeviceId: { in: devices.map((device) => device.id) },
        },
        select: { voiceDeviceId: true },
      })
    ).map((lease) => lease.voiceDeviceId),
  );
  return credentials.flatMap((credential) => {
    const device = devices.find((candidate) => candidate.id === credential.deviceId);
    if (!device || onLease.has(device.id)) return [];
    return [
      {
        deviceId: device.id,
        sipUsername: credential.sipUsername,
        dtmfInfo: device.capabilities.includes('dtmf-info'),
      },
    ];
  });
}

/** directory entry of a Phone line device: registration and the calls it is rung with */
export function phoneLineDeviceXml(input: {
  sipUsername: string;
  sipDomain: string;
  a1Hash: string;
  displayName: string;
  dtmfInfo: boolean;
}): string {
  const dtmf = input.dtmfInfo ? ':dtmf_type=info' : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${xml(input.sipDomain)}"><params><param name="dial-string" value="{^^:sip_invite_domain=\${dialed_domain}:presence_id=\${dialed_user}@\${dialed_domain}${dtmf}}\${sofia_contact(*/\${dialed_user}@\${dialed_domain})}"/></params><groups><group name="default"><users><user id="${xml(input.sipUsername)}"><params><param name="a1-hash" value="${input.a1Hash}"/></params><variables><variable name="user_context" value="${PHONE_LINE_CONTEXT}"/><variable name="effective_caller_id_name" value="${xml(input.displayName)}"/></variables></user></users></group></groups></domain></section></document>`;
}

/**
 * the call-only entry `phone-<extension>`: rings the lease identity (when it is registered) and every live Phone line
 * device of the user at once. Its a1-hash is from a random password nobody holds, and it is never returned for a
 * registration lookup
 */
export function phoneLineTargetXml(input: {
  target: string;
  sipDomain: string;
  a1Hash: string;
  /** the registrations to ring: the lease identity (the extension) and the Phone line devices */
  devices: readonly { sipUsername: string; dtmfInfo: boolean }[];
}): string {
  const legs = input.devices
    .map(
      (device) =>
        `${device.dtmfInfo ? '[dtmf_type=info]' : ''}\${sofia_contact(*/${device.sipUsername}@\${dialed_domain})}`,
    )
    .join(',');
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${xml(input.sipDomain)}"><groups><group name="default"><users><user id="${xml(input.target)}"><params><param name="a1-hash" value="${input.a1Hash}"/><param name="dial-string" value="${xml(`{^^:sip_invite_domain=\${dialed_domain}}${legs}`)}"/></params></user></users></group></groups></domain></section></document>`;
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
