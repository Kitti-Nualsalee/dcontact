/**
 * Owner: Agent Workspace — voice devices of the Device Hub (#1100, ADR-039)
 *
 * - a voice device is an external softphone of one Agent; it is revoked by UPDATE and never deleted
 * - a work-session lease has at most one active voice device; attaching or switching is refused while the Agent
 *   has voice work in hand (ASSIGNED/ACTIVE/WRAPUP), revokes the lease's SIP credential and is audited
 * - only the attached device receives the lease's SIP credential and call commands
 * - a device lost while the Agent is AVAILABLE and idle makes the Agent not ready (BREAK `voice_device_lost`);
 *   right after an API start it has `WORK_SESSION_RECOVERY_MS` to reconnect first, like the lease
 */
import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import {
  DEVICE_HEARTBEAT_TIMEOUT_MS,
  parseDeviceStatus,
  type DeviceCapability,
  type DeviceCommandAction,
  type DeviceKind,
  type DeviceStatus,
} from '@d-contact/device-protocol';
import { openConsultOf } from './consulted-agent.js';
import { tenantHasPhone } from './phone-line-credentials.js';
import type {
  AgentSipCredentialLease,
  AgentSipCredentialService,
} from './agent-sip-credentials.js';
import { WORK_SESSION_RECOVERY_MS, type SipRegistrationRevocationSink } from './work-session.js';

type Tx = Prisma.TransactionClient;

export const MAX_VOICE_DEVICES_PER_AGENT = 10;

export type VoiceDeviceErrorCode =
  | 'VALIDATION_FAILED'
  | 'AGENT_NOT_FOUND'
  /** the Admin named a user this tenant does not have */
  | 'USER_NOT_FOUND'
  | 'DEVICE_UNKNOWN'
  | 'DEVICE_REVOKED'
  | 'DEVICE_KIND_CHANGED'
  | 'DEVICE_LIMIT'
  | 'DEVICE_OFFLINE'
  | 'DEVICE_NOT_ATTACHED'
  /** #1112: no Phone line for this device now (no `module_phone`, inactive user, device offline) */
  | 'PHONE_LINE_UNAVAILABLE'
  | 'SIMULATOR_NO_SIP'
  | 'WORK_SESSION_CHANGED'
  | 'VOICE_DEVICE_CHANGED'
  | 'VOICE_DEVICE_BUSY'
  | 'INTERACTION_NOT_FOUND'
  | 'PHONE_CALL_NOT_FOUND'
  | 'PHONE_CALL_NOT_ACTIVE'
  /** #1112: no single D-Phone of the user is in the Phone call */
  | 'DEVICE_NOT_IN_CALL'
  /** #1112: the tenant has no Phone (`module_phone`) */
  | 'PHONE_NOT_ENABLED'
  | 'INTERACTION_NOT_RINGING'
  | 'INTERACTION_NOT_ACTIVE'
  | 'COMMAND_ID_REUSED'
  | 'COMMAND_IN_PROGRESS';

export class VoiceDeviceError extends Error {
  constructor(
    readonly code: VoiceDeviceErrorCode,
    readonly detail?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'VoiceDeviceError';
  }
}

export interface VoiceDeviceActor {
  tenantId: string;
  userId: string;
}

/**
 * who may see and revoke the devices of `actor.userId`:
 * - `agent`: the Agent themself, in the Workspace
 * - `phone`: a user with `phone.use` themself, Agent or not, while the tenant has Phone
 * - `admin`: an Admin of the tenant for any of its users, also a disabled one. `authorize` proves the Admin in the
 *   same transaction
 */
export type VoiceDeviceAccess =
  | { as: 'agent' }
  | { as: 'phone' }
  | { as: 'admin'; adminUserId: string; authorize: (tx: Tx) => Promise<unknown> };

export interface VoiceDeviceView {
  deviceId: string;
  kind: DeviceKind;
  label: string;
  appVersion: string;
  capabilities: string[];
  online: boolean;
  status: DeviceStatus | null;
  attached: boolean;
  lastSeenAt: string;
}

export interface RegisterInput {
  deviceId?: string;
  kind: DeviceKind;
  label: string;
  appVersion: string;
  capabilities: DeviceCapability[];
  connectionId: string;
  correlationId: string;
  /**
   * #1112: the signed-in user has `phone.use`, so a user who is not an Agent may connect a device for the Phone line
   * (ADR-040 option B); without it only an Agent may
   */
  phoneLine?: boolean;
}

export interface CommandPlan {
  deviceId: string;
  /** the result of an earlier command with the same commandId, or of the first accept/reject of this offer */
  replay?: { commandId: string; result: Prisma.JsonValue };
}

const DEVICE_COMMAND_RECEIPT: Record<DeviceCommandAction, string> = {
  accept: 'VOICE_DEVICE_ACCEPT',
  reject: 'VOICE_DEVICE_REJECT',
  hangup: 'VOICE_DEVICE_HANGUP',
  mute: 'VOICE_DEVICE_MUTE',
  unmute: 'VOICE_DEVICE_UNMUTE',
};

const VOICE_WORK = ['ASSIGNED', 'ACTIVE', 'WRAPUP'] as const;

/** a reserved command whose instance stopped before writing the result stops blocking after this */
export const PENDING_STALE_MS = 10_000;

function outcomeOf(result: Prisma.JsonValue): string | undefined {
  return result && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>).outcome?.toString()
    : undefined;
}

/** a device counts as online while a socket holds it and it was seen within the heartbeat timeout */
function online(device: { connectionId: string | null; lastSeenAt: Date }, now: Date): boolean {
  return (
    device.connectionId !== null &&
    now.getTime() - device.lastSeenAt.getTime() <= DEVICE_HEARTBEAT_TIMEOUT_MS
  );
}

function status(value: Prisma.JsonValue | null): DeviceStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return parseDeviceStatus(value as Record<string, unknown>) ?? null;
}

/** used by the AVAILABLE check: an attached device must be online, SIP registered and have a ready microphone */
export async function voiceDeviceReady(
  tx: Tx,
  tenantId: string,
  deviceId: string,
  now = new Date(),
): Promise<boolean> {
  const device = await tx.agentVoiceDevice.findFirst({
    where: { tenantId, id: deviceId, revokedAt: null },
    select: { connectionId: true, lastSeenAt: true, status: true },
  });
  if (!device || !online(device, now)) return false;
  const current = status(device.status);
  return current?.sip === 'REGISTERED' && current.microphone === 'READY';
}

export class VoiceDeviceStore {
  private readonly now: () => Date;
  private readonly id: () => string;

  constructor(
    private readonly database: PrismaClient,
    private readonly options: {
      sipCredentials: AgentSipCredentialService;
      sipRegistrations?: SipRegistrationRevocationSink;
      /** when the process started, for `WORK_SESSION_RECOVERY_MS`; absent = no recovery time */
      startedAt?: Date;
      now?: () => Date;
      id?: () => string;
    },
  ) {
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? randomUUID;
  }

  /** a device opened a socket: registers a new device or reconnects a known one */
  async register(
    actor: VoiceDeviceActor,
    input: RegisterInput,
  ): Promise<{ deviceId: string; attachedLeaseId: string | null; phoneLine: boolean }> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      // #1112: the Phone line needs `phone.use` (checked by the caller) and a tenant with Phone
      const phoneLine = input.phoneLine === true && (await tenantHasPhone(tx, actor.tenantId));
      if (phoneLine) await this.requireActiveUser(tx, actor);
      else await this.requireAgent(tx, actor);
      const now = this.now();
      if (input.deviceId) {
        const [existing] = await tx.$queryRaw<
          { user_id: string; kind: string; revoked_at: Date | null }[]
        >(Prisma.sql`SELECT user_id, kind, revoked_at FROM agent_voice_devices
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${input.deviceId}::uuid FOR UPDATE`);
        if (!existing || existing.user_id !== actor.userId)
          throw new VoiceDeviceError('DEVICE_UNKNOWN');
        if (existing.revoked_at) throw new VoiceDeviceError('DEVICE_REVOKED');
        if (existing.kind !== input.kind) throw new VoiceDeviceError('DEVICE_KIND_CHANGED');
        await tx.agentVoiceDevice.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: input.deviceId } },
          data: {
            label: input.label,
            appVersion: input.appVersion,
            capabilities: input.capabilities,
            status: Prisma.DbNull,
            connectionId: input.connectionId,
            connectedAt: now,
            lastSeenAt: now,
          },
        });
        return {
          deviceId: input.deviceId,
          attachedLeaseId: await this.attachedLease(tx, actor, input.deviceId),
          phoneLine,
        };
      }
      await this.lockAgent(tx, actor);
      const count = await tx.agentVoiceDevice.count({
        where: { tenantId: actor.tenantId, userId: actor.userId, revokedAt: null },
      });
      if (count >= MAX_VOICE_DEVICES_PER_AGENT) throw new VoiceDeviceError('DEVICE_LIMIT');
      const deviceId = this.id();
      await tx.agentVoiceDevice.create({
        data: {
          tenantId: actor.tenantId,
          id: deviceId,
          userId: actor.userId,
          kind: input.kind,
          label: input.label,
          appVersion: input.appVersion,
          capabilities: input.capabilities,
          connectionId: input.connectionId,
          connectedAt: now,
          lastSeenAt: now,
        },
      });
      await this.audit(tx, actor, deviceId, null, 'REGISTERED', input.correlationId);
      return { deviceId, attachedLeaseId: null, phoneLine };
    });
  }

  /**
   * #1112 (ADR-039 item 6): the mobile's push token. Only the connection that holds the device may set it; a
   * token another of the user's devices had moves here (the same phone signed in again)
   */
  async setPushToken(
    actor: VoiceDeviceActor,
    deviceId: string,
    connectionId: string,
    token: string | null,
  ): Promise<boolean> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      const now = this.now();
      const updated = await tx.agentVoiceDevice.updateMany({
        where: {
          tenantId: actor.tenantId,
          id: deviceId,
          userId: actor.userId,
          connectionId,
          kind: 'mobile',
          revokedAt: null,
        },
        data: { pushToken: token, pushTokenUpdatedAt: now },
      });
      if (!updated.count) return false;
      if (token)
        await tx.agentVoiceDevice.updateMany({
          where: { tenantId: actor.tenantId, pushToken: token, id: { not: deviceId } },
          data: { pushToken: null, pushTokenUpdatedAt: now },
        });
      return true;
    });
  }

  /** #1112: the user lost `phone.use`: the device keeps customer work but holds no Phone line any more */
  async revokePhoneLine(actor: VoiceDeviceActor, deviceId: string): Promise<void> {
    await withTenantDatabaseTransaction(this.database, actor.tenantId, (tx) =>
      tx.phoneLineCredential.updateMany({
        where: { tenantId: actor.tenantId, userId: actor.userId, deviceId, revokedAt: null },
        data: { revokedAt: this.now() },
      }),
    );
  }

  /**
   * the device is still there. Returns false when this connection no longer holds the device (replaced, revoked or
   * swept), and the lease the device is attached to now
   */
  async seen(
    actor: VoiceDeviceActor,
    deviceId: string,
    connectionId: string,
    reported?: DeviceStatus,
  ): Promise<{ held: boolean; attachedLeaseId: string | null }> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      const updated = await tx.agentVoiceDevice.updateMany({
        where: { tenantId: actor.tenantId, id: deviceId, connectionId, revokedAt: null },
        data: {
          lastSeenAt: this.now(),
          ...(reported ? { status: reported as unknown as Prisma.InputJsonObject } : {}),
        },
      });
      if (!updated.count) return { held: false, attachedLeaseId: null };
      return { held: true, attachedLeaseId: await this.attachedLease(tx, actor, deviceId) };
    });
  }

  /** the socket closed: release the device and make an idle AVAILABLE Agent not ready if it was the voice device */
  async disconnected(
    actor: VoiceDeviceActor,
    deviceId: string,
    connectionId: string,
    correlationId: string,
  ): Promise<boolean> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      await this.lockAgent(tx, actor);
      const updated = await tx.agentVoiceDevice.updateMany({
        where: { tenantId: actor.tenantId, id: deviceId, connectionId },
        data: { connectionId: null, connectedAt: null },
      });
      if (!updated.count) return false;
      await this.loseIfActive(tx, actor, deviceId, correlationId);
      return true;
    });
  }

  /**
   * devices whose instance stopped without closing them (crash): treated like a closed socket.
   * Right after an API start a device last seen before it is still waited for: nothing answered it meanwhile
   */
  async sweep(): Promise<Array<VoiceDeviceActor & { deviceId: string }>> {
    const now = this.now().getTime();
    const cutoff = new Date(now - DEVICE_HEARTBEAT_TIMEOUT_MS);
    const { startedAt } = this.options;
    const recovering = startedAt && now < startedAt.getTime() + WORK_SESSION_RECOVERY_MS;
    const lastSeenAt = { lt: cutoff, ...(recovering ? { gte: startedAt } : {}) };
    const tenants = await this.database.tenant.findMany({
      where: { lifecycleStatus: 'ACTIVE' },
      select: { id: true },
    });
    const lost: Array<VoiceDeviceActor & { deviceId: string }> = [];
    for (const tenant of tenants) {
      const stale = await withTenantDatabaseTransaction(this.database, tenant.id, (tx) =>
        tx.agentVoiceDevice.findMany({
          where: { tenantId: tenant.id, connectionId: { not: null }, lastSeenAt },
          select: { id: true, userId: true, connectionId: true },
        }),
      );
      for (const device of stale) {
        const actor = { tenantId: tenant.id, userId: device.userId };
        if (await this.disconnected(actor, device.id, device.connectionId!, `sweep:${device.id}`))
          lost.push({ ...actor, deviceId: device.id });
      }
    }
    return lost;
  }

  async list(
    actor: VoiceDeviceActor,
    access: VoiceDeviceAccess = { as: 'agent' },
  ): Promise<{
    devices: VoiceDeviceView[];
    attachedDeviceId: string | null;
    leaseId: string | null;
    /** how many devices the user may have; at this number a new one is refused with DEVICE_LIMIT */
    deviceLimit: number;
  }> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      await this.requireAccess(tx, actor, access);
      const now = this.now();
      const lease = await tx.agentWorkSessionLease.findFirst({
        where: { tenantId: actor.tenantId, userId: actor.userId, releasedAt: null },
        select: { id: true, voiceDeviceId: true },
      });
      const devices = await tx.agentVoiceDevice.findMany({
        where: { tenantId: actor.tenantId, userId: actor.userId, revokedAt: null },
        orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }],
      });
      return {
        leaseId: lease?.id ?? null,
        attachedDeviceId: lease?.voiceDeviceId ?? null,
        deviceLimit: MAX_VOICE_DEVICES_PER_AGENT,
        devices: devices.map((device) => {
          const isOnline = online(device, now);
          return {
            deviceId: device.id,
            kind: device.kind as DeviceKind,
            label: device.label,
            appVersion: device.appVersion,
            capabilities: device.capabilities,
            online: isOnline,
            status: isOnline ? status(device.status) : null,
            attached: device.id === lease?.voiceDeviceId,
            lastSeenAt: device.lastSeenAt.toISOString(),
          };
        }),
      };
    });
  }

  /**
   * makes `deviceId` the active voice device of the lease (`null` detaches). `expectedDeviceId` must equal the current
   * one, so two screens cannot switch over each other. Refused while the Agent has voice work in hand
   */
  async attach(
    actor: VoiceDeviceActor,
    input: {
      leaseId: string;
      deviceId: string | null;
      expectedDeviceId: string | null;
      correlationId: string;
    },
  ): Promise<{ attachedDeviceId: string | null; previousDeviceId: string | null }> {
    const pending: Array<() => void> = [];
    const result = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      async (tx) => {
        await this.requireAgent(tx, actor);
        await this.lockAgent(tx, actor);
        const [lease] = await tx.$queryRaw<{ id: string; voice_device_id: string | null }[]>(
          Prisma.sql`SELECT id, voice_device_id FROM agent_work_session_leases
          WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
            AND id = ${input.leaseId}::uuid AND released_at IS NULL
            AND expires_at > ${this.now()} FOR UPDATE`,
        );
        if (!lease) throw new VoiceDeviceError('WORK_SESSION_CHANGED');
        const previous = lease.voice_device_id;
        if (previous === input.deviceId)
          return { attachedDeviceId: previous, previousDeviceId: previous };
        if (previous !== input.expectedDeviceId)
          throw new VoiceDeviceError('VOICE_DEVICE_CHANGED', { attachedDeviceId: previous });
        if (input.deviceId) {
          const device = await tx.agentVoiceDevice.findFirst({
            where: {
              tenantId: actor.tenantId,
              id: input.deviceId,
              userId: actor.userId,
              revokedAt: null,
            },
            select: { connectionId: true, lastSeenAt: true },
          });
          if (!device) throw new VoiceDeviceError('DEVICE_UNKNOWN');
          if (!online(device, this.now())) throw new VoiceDeviceError('DEVICE_OFFLINE');
        }
        if (await this.busy(tx, actor)) throw new VoiceDeviceError('VOICE_DEVICE_BUSY');
        await this.revokeLeaseCredential(tx, actor, lease.id, pending);
        await tx.agentWorkSessionLease.update({
          where: { id: lease.id },
          data: { voiceDeviceId: input.deviceId },
        });
        // the new holder has not registered SIP yet: no call may be offered until the Agent is ready again
        await this.notReadyIfAvailable(tx, actor, 'voice_device_changed');
        if (input.deviceId)
          await this.audit(
            tx,
            actor,
            input.deviceId,
            lease.id,
            previous ? 'SWITCHED' : 'ATTACHED',
            input.correlationId,
          );
        else if (previous)
          await this.audit(tx, actor, previous, lease.id, 'DETACHED', input.correlationId);
        return { attachedDeviceId: input.deviceId, previousDeviceId: previous };
      },
    );
    for (const send of pending) send();
    return result;
  }

  /** revokes one of the user's devices (lost or replaced); refused while it holds customer work */
  async revoke(
    actor: VoiceDeviceActor,
    deviceId: string,
    correlationId: string,
    access: VoiceDeviceAccess = { as: 'agent' },
  ): Promise<{ detachedLeaseId: string | null }> {
    const pending: Array<() => void> = [];
    const result = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      async (tx) => {
        await this.requireAccess(tx, actor, access);
        await this.lockAgent(tx, actor);
        const [device] = await tx.$queryRaw<{ revoked_at: Date | null }[]>(
          Prisma.sql`SELECT revoked_at FROM agent_voice_devices WHERE tenant_id = ${actor.tenantId}::uuid
          AND id = ${deviceId}::uuid AND user_id = ${actor.userId}::uuid FOR UPDATE`,
        );
        if (!device) throw new VoiceDeviceError('DEVICE_UNKNOWN');
        if (device.revoked_at) return { detachedLeaseId: null };
        const [lease] = await tx.$queryRaw<{ id: string }[]>(
          Prisma.sql`SELECT id FROM agent_work_session_leases WHERE tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid AND released_at IS NULL AND voice_device_id = ${deviceId}::uuid
          FOR UPDATE`,
        );
        if (lease) {
          if (await this.busy(tx, actor)) throw new VoiceDeviceError('VOICE_DEVICE_BUSY');
          await this.revokeLeaseCredential(tx, actor, lease.id, pending);
          await tx.agentWorkSessionLease.update({
            where: { id: lease.id },
            data: { voiceDeviceId: null },
          });
          await this.notReadyIfAvailable(tx, actor, 'voice_device_revoked');
        }
        await tx.agentVoiceDevice.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: deviceId } },
          data: { revokedAt: this.now(), connectionId: null, connectedAt: null },
        });
        // #1112: a revoked device keeps no Phone line either
        await tx.phoneLineCredential.updateMany({
          where: { tenantId: actor.tenantId, deviceId, revokedAt: null },
          data: { revokedAt: this.now() },
        });
        await this.audit(
          tx,
          actor,
          deviceId,
          lease?.id ?? null,
          'REVOKED',
          correlationId,
          access.as === 'admin' ? access.adminUserId : null,
        );
        return { detachedLeaseId: lease?.id ?? null };
      },
    );
    for (const send of pending) send();
    return result;
  }

  /** the SIP credential of the lease, issued only to the attached device that is not a simulator */
  /**
   * the SIP identity for a device: the lease identity while the device is attached to the user's lease, otherwise
   * (#1112, `phoneLine` = the user has `phone.use`) the device's own Phone line identity
   */
  async issueCredentials(
    actor: VoiceDeviceActor,
    deviceId: string,
    options: { phoneLine?: boolean } = {},
  ): Promise<AgentSipCredentialLease> {
    const lease = await withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      const device = await tx.agentVoiceDevice.findFirst({
        where: { tenantId: actor.tenantId, id: deviceId, userId: actor.userId, revokedAt: null },
        select: { kind: true },
      });
      if (!device) throw new VoiceDeviceError('DEVICE_UNKNOWN');
      if (device.kind === 'simulator') throw new VoiceDeviceError('SIMULATOR_NO_SIP');
      return tx.agentWorkSessionLease.findFirst({
        where: {
          tenantId: actor.tenantId,
          userId: actor.userId,
          releasedAt: null,
          voiceDeviceId: deviceId,
        },
        select: { id: true },
      });
    });
    if (!lease) {
      if (!options.phoneLine || !this.options.sipCredentials.issuePhoneLine)
        throw new VoiceDeviceError('DEVICE_NOT_ATTACHED');
      try {
        return await this.options.sipCredentials.issuePhoneLine({
          tenantId: actor.tenantId,
          userId: actor.userId,
          deviceId,
        });
      } catch (error) {
        if (error instanceof ForbiddenException)
          throw new VoiceDeviceError('PHONE_LINE_UNAVAILABLE');
        throw error;
      }
    }
    try {
      return await this.options.sipCredentials.issue({
        tenantId: actor.tenantId,
        userId: actor.userId,
        workSessionLeaseId: lease.id,
        // checked again under the lease lock: a device switched out or revoked meanwhile gets nothing
        voiceDeviceId: deviceId,
      });
    } catch (error) {
      if (error instanceof ConflictException) throw new VoiceDeviceError('DEVICE_NOT_ATTACHED');
      throw error;
    }
  }

  /**
   * validates a command from Softphone control, reserves its receipt (PENDING) under the interaction lock and finds
   * the device to send it to. Accept and reject are taken once per interaction: while one is in flight another is
   * refused, and once one has a result a later one replays it. An unknown result (NO_ACK, or PENDING older than
   * PENDING_STALE_MS) does not count, so the Agent can try again
   */
  async planCommand(
    actor: VoiceDeviceActor,
    input: {
      /** the work session whose attached D-Phone takes the command; none for a Phone call (#1112) */
      leaseId: string | null;
      commandId: string;
      action: DeviceCommandAction;
      interactionId: string;
      correlationId: string;
      /** #1112: the command is for the Phone call `interactionId` names, not for customer work */
      phoneCall?: boolean;
    },
  ): Promise<CommandPlan> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      const receipt = await this.receipt(tx, actor, input);
      if (receipt) return receipt;
      let lease: { voiceDeviceId: string | null } | null = null;
      if (input.leaseId !== null) {
        lease = await tx.agentWorkSessionLease.findFirst({
          where: {
            id: input.leaseId,
            tenantId: actor.tenantId,
            userId: actor.userId,
            releasedAt: null,
          },
          select: { voiceDeviceId: true },
        });
        if (!lease) throw new VoiceDeviceError('WORK_SESSION_CHANGED');
        if (!lease.voiceDeviceId) throw new VoiceDeviceError('DEVICE_NOT_ATTACHED');
      } else if (!input.phoneCall) {
        throw new VoiceDeviceError('VALIDATION_FAILED', { field: 'leaseId' });
      } else if (input.action !== 'mute' && input.action !== 'unmute') {
        // without a work session only the microphone: the Phone page hangs up through Phone itself
        throw new VoiceDeviceError('VALIDATION_FAILED', { field: 'action' });
      } else if (!(await tenantHasPhone(tx, actor.tenantId))) {
        throw new VoiceDeviceError('PHONE_NOT_ENABLED');
      }
      let deviceId = lease?.voiceDeviceId ?? null;
      let consult: { state: string } | null = null;
      if (input.phoneCall) {
        // a Phone call is not offered: only its device answered, so only mute, unmute and hang up apply
        if (input.action === 'accept' || input.action === 'reject')
          throw new VoiceDeviceError('VALIDATION_FAILED', { field: 'action' });
        const [call] = await tx.$queryRaw<{ live: boolean }[]>(
          Prisma.sql`SELECT status = 'ANSWERED' OR (status = 'DIALING' AND device_answered_at IS NOT NULL) AS live
            FROM phone_calls WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${input.interactionId}::uuid
              AND user_id = ${actor.userId}::uuid
            FOR UPDATE`,
        );
        if (!call) throw new VoiceDeviceError('PHONE_CALL_NOT_FOUND');
        if (!call.live) throw new VoiceDeviceError('PHONE_CALL_NOT_ACTIVE');
        if (!deviceId) {
          const device = await this.inCallDevice(tx, actor);
          if (!device) throw new VoiceDeviceError('DEVICE_NOT_IN_CALL');
          deviceId = device.deviceId;
        }
      } else {
        const [work] = await tx.$queryRaw<{ state: string; clickToCall: boolean }[]>(
          Prisma.sql`SELECT state, COALESCE(metadata->>'source' = 'DPHONE_CLICK_TO_CALL', false) AS "clickToCall"
            FROM interactions WHERE tenant_id = ${actor.tenantId}::uuid
            AND id = ${input.interactionId}::uuid AND agent_id = ${actor.userId}::uuid AND channel = 'VOICE'
            FOR UPDATE`,
        );
        // #1267 the call of a colleague before a transfer has no interaction: the request names it
        consult = work ? null : await this.consult(tx, actor, input.interactionId);
        const interaction = work ?? consult;
        if (!interaction) throw new VoiceDeviceError('INTERACTION_NOT_FOUND');
        if (input.action === 'accept' || input.action === 'reject') {
          const earlier = await tx.commandReceipt.findMany({
            where: {
              tenantId: actor.tenantId,
              actorUserId: actor.userId,
              resourceId: input.interactionId,
              action: { in: [DEVICE_COMMAND_RECEIPT.accept, DEVICE_COMMAND_RECEIPT.reject] },
            },
            orderBy: { createdAt: 'asc' },
            select: { commandId: true, result: true, createdAt: true },
          });
          const now = this.now().getTime();
          for (const row of earlier) {
            const outcome = outcomeOf(row.result);
            if (outcome === 'NO_ACK') continue;
            if (outcome === 'PENDING') {
              if (now - row.createdAt.getTime() < PENDING_STALE_MS)
                throw new VoiceDeviceError('COMMAND_IN_PROGRESS');
              continue;
            }
            return {
              deviceId: deviceId ?? '',
              replay: { commandId: row.commandId, result: row.result },
            };
          }
          if (interaction.state !== 'ASSIGNED')
            throw new VoiceDeviceError('INTERACTION_NOT_RINGING');
        } else if (
          // #1359 a call the Agent dialled is theirs to end or mute while the customer is still ringing
          interaction.state !== 'ACTIVE' &&
          !(work?.clickToCall && interaction.state === 'ASSIGNED')
        ) {
          throw new VoiceDeviceError('INTERACTION_NOT_ACTIVE');
        }
      }
      const target = deviceId;
      if (!target) throw new VoiceDeviceError('DEVICE_NOT_ATTACHED');
      if (input.action !== 'hangup') {
        const device = await tx.agentVoiceDevice.findFirst({
          where: { tenantId: actor.tenantId, id: target, userId: actor.userId, revokedAt: null },
          select: { connectionId: true, lastSeenAt: true },
        });
        if (!device || !online(device, this.now())) throw new VoiceDeviceError('DEVICE_OFFLINE');
      }
      await tx.commandReceipt.create({
        data: {
          tenantId: actor.tenantId,
          commandId: input.commandId,
          actorUserId: actor.userId,
          action: DEVICE_COMMAND_RECEIPT[input.action],
          resourceId: input.interactionId,
          result: { commandId: input.commandId, outcome: 'PENDING' },
          createdAt: this.now(),
        },
      });
      await tx.agentVoiceDeviceEvent.create({
        data: {
          id: this.id(),
          tenantId: actor.tenantId,
          userId: actor.userId,
          deviceId: target,
          leaseId: input.leaseId,
          action: 'COMMAND_SENT',
          command: input.action,
          interactionId: input.phoneCall || consult ? null : input.interactionId,
          correlationId: input.correlationId.slice(0, 128),
        },
      });
      return { deviceId: target };
    });
  }

  /** stores the result of a reserved command; a result is written once */
  async recordCommand(
    actor: VoiceDeviceActor,
    commandId: string,
    result: Prisma.InputJsonObject,
  ): Promise<Prisma.JsonValue> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; result: Prisma.JsonValue }[]>(
        Prisma.sql`SELECT id, result FROM command_receipts WHERE tenant_id = ${actor.tenantId}::uuid
          AND command_id = ${commandId}::uuid AND actor_user_id = ${actor.userId}::uuid FOR UPDATE`,
      );
      if (!row) throw new VoiceDeviceError('COMMAND_ID_REUSED');
      if (outcomeOf(row.result) !== 'PENDING') return row.result;
      await tx.commandReceipt.update({ where: { id: row.id }, data: { result } });
      return result as Prisma.JsonValue;
    });
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * #1112: the D-Phone of the user on the Phone call: the one device online that reports a call. A device
   * attached to the work session is left out while the user has customer voice work (a forced state may let
   * a customer call in during a Phone call), and when several remain the call is not guessed: none.
   */
  private async inCallDevice(
    tx: Tx,
    actor: VoiceDeviceActor,
  ): Promise<{ deviceId: string; muted: boolean } | null> {
    const now = this.now();
    const devices = await tx.agentVoiceDevice.findMany({
      where: {
        tenantId: actor.tenantId,
        userId: actor.userId,
        revokedAt: null,
        connectionId: { not: null },
      },
      select: { id: true, connectionId: true, lastSeenAt: true, status: true },
    });
    let found = devices.flatMap((device) => {
      const current = status(device.status);
      return online(device, now) && current?.call === 'ACTIVE'
        ? [{ deviceId: device.id, muted: current.muted }]
        : [];
    });
    if (found.length === 0) return null;
    const [work] = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM interactions WHERE tenant_id = ${actor.tenantId}::uuid
        AND agent_id = ${actor.userId}::uuid AND channel = 'VOICE' AND state IN ('ASSIGNED', 'ACTIVE', 'WRAPUP')
        LIMIT 1`,
    );
    if (work || (await openConsultOf(tx, actor.tenantId, actor.userId))) {
      const lease = await tx.agentWorkSessionLease.findFirst({
        where: { tenantId: actor.tenantId, userId: actor.userId, releasedAt: null },
        select: { voiceDeviceId: true },
      });
      found = found.filter((device) => device.deviceId !== lease?.voiceDeviceId);
    }
    return found.length === 1 ? found[0]! : null;
  }

  /** #1112: the D-Phone on the user's Phone call, for its microphone; null when the call is not on a D-Phone now */
  async phoneCallDevice(
    actor: VoiceDeviceActor,
    phoneCallId: string,
  ): Promise<{ deviceId: string; muted: boolean } | null> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
      if (!(await tenantHasPhone(tx, actor.tenantId)))
        throw new VoiceDeviceError('PHONE_NOT_ENABLED');
      const [call] = await tx.$queryRaw<{ live: boolean }[]>(
        Prisma.sql`SELECT status = 'ANSWERED' OR (status = 'DIALING' AND device_answered_at IS NOT NULL) AS live
          FROM phone_calls WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${phoneCallId}::uuid
            AND user_id = ${actor.userId}::uuid`,
      );
      if (!call) throw new VoiceDeviceError('PHONE_CALL_NOT_FOUND');
      return call.live ? this.inCallDevice(tx, actor) : null;
    });
  }

  private async receipt(
    tx: Tx,
    actor: VoiceDeviceActor,
    input: { commandId: string; action: DeviceCommandAction; interactionId: string },
  ): Promise<CommandPlan | null> {
    const receipt = await tx.commandReceipt.findUnique({
      where: { tenantId_commandId: { tenantId: actor.tenantId, commandId: input.commandId } },
      select: { actorUserId: true, action: true, resourceId: true, result: true },
    });
    if (!receipt) return null;
    if (
      receipt.actorUserId !== actor.userId ||
      receipt.action !== DEVICE_COMMAND_RECEIPT[input.action] ||
      receipt.resourceId !== input.interactionId
    )
      throw new VoiceDeviceError('COMMAND_ID_REUSED');
    // the same command is still waiting for its device: a retry must not send it twice
    if (outcomeOf(receipt.result) === 'PENDING') throw new VoiceDeviceError('COMMAND_IN_PROGRESS');
    return { deviceId: '', replay: { commandId: input.commandId, result: receipt.result } };
  }

  private async attachedLease(
    tx: Tx,
    actor: VoiceDeviceActor,
    deviceId: string,
  ): Promise<string | null> {
    const lease = await tx.agentWorkSessionLease.findFirst({
      where: {
        tenantId: actor.tenantId,
        userId: actor.userId,
        releasedAt: null,
        voiceDeviceId: deviceId,
      },
      select: { id: true },
    });
    return lease?.id ?? null;
  }

  private async requireAccess(tx: Tx, actor: VoiceDeviceActor, access: VoiceDeviceAccess) {
    if (access.as === 'agent') return this.requireAgent(tx, actor);
    if (access.as === 'phone') {
      if (!(await tenantHasPhone(tx, actor.tenantId)))
        throw new VoiceDeviceError('PHONE_NOT_ENABLED');
      return this.requireActiveUser(tx, actor);
    }
    await access.authorize(tx);
    const user = await tx.user.findFirst({
      where: { id: actor.userId, tenantId: actor.tenantId },
      select: { id: true },
    });
    if (!user) throw new VoiceDeviceError('USER_NOT_FOUND');
  }

  private async requireActiveUser(tx: Tx, actor: VoiceDeviceActor) {
    const user = await tx.user.findFirst({
      where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
      select: { id: true },
    });
    if (!user) throw new VoiceDeviceError('AGENT_NOT_FOUND');
  }

  private async requireAgent(tx: Tx, actor: VoiceDeviceActor) {
    const agent = await tx.user.findFirst({
      where: { id: actor.userId, tenantId: actor.tenantId, role: 'AGENT', isActive: true },
      select: { id: true },
    });
    if (!agent) throw new VoiceDeviceError('AGENT_NOT_FOUND');
  }

  private async busy(tx: Tx, actor: VoiceDeviceActor): Promise<boolean> {
    const work = await tx.interaction.count({
      where: {
        tenantId: actor.tenantId,
        agentId: actor.userId,
        channel: 'VOICE',
        state: { in: [...VOICE_WORK] },
      },
    });
    return work > 0 || (await openConsultOf(tx, actor.tenantId, actor.userId)) !== null;
  }

  /** #1267 the call of a colleague in the states of an interaction; its row lock keeps the answer true */
  private async consult(
    tx: Tx,
    actor: VoiceDeviceActor,
    id: string,
  ): Promise<{ state: string } | null> {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM voice_transfers
      WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`);
    const consult = await openConsultOf(tx, actor.tenantId, actor.userId, { id });
    if (!consult) return null;
    if (consult.status === 'REQUESTED') return { state: 'QUEUED' };
    return { state: consult.status === 'RINGING' ? 'ASSIGNED' : 'ACTIVE' };
  }

  private async revokeLeaseCredential(
    tx: Tx,
    actor: VoiceDeviceActor,
    leaseId: string,
    pending: Array<() => void>,
  ) {
    const credential = await tx.agentSipCredential.findUnique({
      where: { workSessionLeaseId: leaseId },
      select: { extension: true, sipDomain: true, telephonyNodeId: true, revokedAt: true },
    });
    if (!credential || credential.revokedAt) return;
    await tx.agentSipCredential.update({
      where: { workSessionLeaseId: leaseId },
      data: { revokedAt: this.now() },
    });
    pending.push(() =>
      this.options.sipRegistrations?.flush({
        tenantId: actor.tenantId,
        extension: credential.extension,
        sipDomain: credential.sipDomain,
        telephonyNodeId: credential.telephonyNodeId,
        workSessionLeaseId: leaseId,
      }),
    );
  }

  /** the Agent row is locked before the lease, in the same order as the Agent's own state change */
  private async lockAgent(tx: Tx, actor: VoiceDeviceActor) {
    await tx.$queryRaw`SELECT id FROM users WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${actor.userId}::uuid FOR NO KEY UPDATE`;
  }

  /** the caller holds the Agent lock */
  private async notReadyIfAvailable(tx: Tx, actor: VoiceDeviceActor, reason: string) {
    const latest = await tx.agentStateLog.findFirst({
      where: { tenantId: actor.tenantId, userId: actor.userId },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      select: { state: true },
    });
    if (latest?.state !== 'AVAILABLE') return false;
    await tx.agentStateLog.create({
      data: { tenantId: actor.tenantId, userId: actor.userId, state: 'BREAK', reason },
    });
    return true;
  }

  private async loseIfActive(
    tx: Tx,
    actor: VoiceDeviceActor,
    deviceId: string,
    correlationId: string,
  ) {
    const leaseId = await this.attachedLease(tx, actor, deviceId);
    if (!leaseId) return;
    if (await this.busy(tx, actor)) return;
    await this.notReadyIfAvailable(tx, actor, 'voice_device_lost');
    await this.audit(tx, actor, deviceId, leaseId, 'LOST', correlationId);
  }

  private async audit(
    tx: Tx,
    actor: VoiceDeviceActor,
    deviceId: string,
    leaseId: string | null,
    action: 'REGISTERED' | 'ATTACHED' | 'SWITCHED' | 'DETACHED' | 'LOST' | 'REVOKED',
    correlationId: string,
    /** who did it when it was not the user of the device */
    actorUserId: string | null = null,
  ) {
    await tx.agentVoiceDeviceEvent.create({
      data: {
        id: this.id(),
        tenantId: actor.tenantId,
        userId: actor.userId,
        deviceId,
        leaseId,
        action,
        actorUserId,
        correlationId: correlationId.slice(0, 128),
      },
    });
  }
}
