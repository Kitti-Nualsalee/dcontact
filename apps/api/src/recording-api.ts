import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  HttpCode,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { TelephonyCommand, TelephonyVendor } from '@d-contact/shared';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { supervisesHandlingTeam } from './supervisor-team-access.js';

export const RECORDING_DATABASE = Symbol('RECORDING_DATABASE');
export const TELEPHONY_COMMAND_PUBLISHER = Symbol('TELEPHONY_COMMAND_PUBLISHER');
export const RECORDING_STORAGE = Symbol('RECORDING_STORAGE');
/**
 * #967: true when `RECORDING_SUPERVISOR_PLAYBACK=on` (not provided = off)
 * once on, a Supervisor listens through `recording-playback-api.ts` and the existing presign route in this file answers 403
 */
export const RECORDING_SUPERVISOR_PLAYBACK = Symbol('RECORDING_SUPERVISOR_PLAYBACK');

export interface TelephonyCommandPublisher {
  publish(input: { tenantId: string; command: TelephonyCommand }): Promise<void>;
}

export interface RecordingStorage {
  presignPlayback(input: {
    tenantId: string;
    storageKey: string;
    expiresInSeconds: number;
    download: boolean;
  }): Promise<{ url: string; expiresAt: Date }>;
  deleteObject(storageKey: string): Promise<void>;
}

interface RecordingControlBody {
  reason?: unknown;
}

interface RecordingPlaybackBody {
  download?: unknown;
}

interface LegalHoldBody {
  reason?: unknown;
}

interface RetentionRunBody {
  now?: unknown;
}

interface PauseInterval {
  startedAt: string;
  endedAt?: string;
  actorUserId: string;
  pauseReason: string;
  resumeReason?: string;
}

function identity(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return request.gatewayIdentity;
}

function requiredIdentifier(value: string, field: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException(`${field} must be a UUID`);
  }
  return value;
}

function requiredReason(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 240) {
    throw new BadRequestException('reason must contain 1-240 characters');
  }
  return value.trim();
}

function retentionNow(value: unknown): Date {
  if (typeof value !== 'string') throw new BadRequestException('now must be an ISO-8601 timestamp');
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()))
    throw new BadRequestException('now must be an ISO-8601 timestamp');
  return parsed;
}

function pauseIntervals(value: Prisma.JsonValue): PauseInterval[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.startedAt !== 'string' ||
      typeof candidate.actorUserId !== 'string' ||
      typeof candidate.pauseReason !== 'string'
    ) {
      return [];
    }
    return [
      {
        startedAt: candidate.startedAt,
        ...(typeof candidate.endedAt === 'string' ? { endedAt: candidate.endedAt } : {}),
        actorUserId: candidate.actorUserId,
        pauseReason: candidate.pauseReason,
        ...(typeof candidate.resumeReason === 'string'
          ? { resumeReason: candidate.resumeReason }
          : {}),
      },
    ];
  });
}

/** how long a pause waits for telephony before it is answered as not confirmed */
const CONFIRM_WAIT_MS = 5_000;
const CONFIRM_POLL_MS = 200;

function telephonyCommand(
  callUuid: string | null,
  interaction: { metadata: Prisma.JsonValue | null },
  recordingPath: string,
  recordingId: string,
  type: 'recording.pause' | 'recording.resume',
): TelephonyCommand {
  if (!callUuid || !interaction.metadata || typeof interaction.metadata !== 'object') {
    throw new ConflictException('recording has no active telephony call');
  }
  const metadata = interaction.metadata as Record<string, unknown>;
  const vendor = metadata.vendor;
  const telephonyNodeId = metadata.telephonyNodeId;
  if (
    (vendor !== 'freeswitch' && vendor !== 'asterisk') ||
    typeof telephonyNodeId !== 'string' ||
    telephonyNodeId.length === 0 ||
    recordingPath.length === 0
  ) {
    throw new ConflictException('recording has no telephony control path');
  }
  return {
    callUuid,
    vendor: vendor as TelephonyVendor,
    telephonyNodeId,
    type,
    recordingPath,
    recordingId,
  };
}

@Controller('api/v1/recordings')
export class RecordingController {
  constructor(
    @Inject(RECORDING_DATABASE) private readonly database: PrismaClient,
    @Inject(TELEPHONY_COMMAND_PUBLISHER)
    private readonly commandPublisher: TelephonyCommandPublisher,
    @Inject(RECORDING_STORAGE) private readonly storage: RecordingStorage,
    @Optional()
    @Inject(RECORDING_SUPERVISOR_PLAYBACK)
    private readonly supervisorPlayback: boolean = false,
  ) {}

  @Post('retention/run')
  @GatewayRoles('admin')
  async runRetention(@Req() request: AuthenticatedGatewayRequest, @Body() body: RetentionRunBody) {
    const actor = identity(request);
    const now = retentionNow(body.now);
    const candidates = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      (transaction) =>
        transaction.recording.findMany({
          where: { tenantId: actor.tenantId, deletedAt: null, endedAt: { not: null } },
          select: {
            id: true,
            storageKey: true,
            endedAt: true,
            interaction: { select: { queue: { select: { recordingRetentionDays: true } } } },
            legalHolds: { where: { releasedAt: null }, select: { id: true } },
          },
        }),
    );
    const due = candidates.filter((recording) => {
      if (!recording.endedAt || recording.legalHolds.length > 0) return false;
      const retentionDays = recording.interaction.queue?.recordingRetentionDays ?? 90;
      return recording.endedAt.getTime() <= now.getTime() - retentionDays * 86_400_000;
    });
    const deletedRecordingIds: string[] = [];
    for (const recording of due) {
      await this.storage.deleteObject(recording.storageKey);
      const deleted = await withTenantDatabaseTransaction(
        this.database,
        actor.tenantId,
        async (transaction) => {
          const result = await transaction.recording.updateMany({
            where: {
              id: recording.id,
              tenantId: actor.tenantId,
              deletedAt: null,
              legalHolds: { none: { releasedAt: null } },
            },
            data: { deletedAt: now },
          });
          if (result.count !== 1) return false;
          await transaction.recordingAuditEvent.create({
            data: {
              tenantId: actor.tenantId,
              recordingId: recording.id,
              actorUserId: actor.userId,
              action: 'RETENTION_DELETED',
              details: { retentionRunAt: now.toISOString() },
            },
          });
          return true;
        },
      );
      if (deleted) deletedRecordingIds.push(recording.id);
    }
    const deletedVoicemailIds = await this.runVoicemailRetention(actor, now);
    return { deletedRecordingIds, deletedVoicemailIds };
  }

  /**
   * #1372 6c messages callers left in a voice flow follow the recording retention of the queue they were left for
   * (owner, 25 Dec 2026): the uploaded file goes, the row stays marked gone.
   */
  private async runVoicemailRetention(
    actor: { tenantId: string; userId: string },
    now: Date,
  ): Promise<string[]> {
    const due = await withTenantDatabaseTransaction(this.database, actor.tenantId, (transaction) =>
      transaction.$queryRaw<
        { id: string; storage_key: string; interaction_id: string }[]
      >(Prisma.sql`
        SELECT vm.id, vm.storage_key, vm.interaction_id
          FROM voice_voicemails vm
          LEFT JOIN queues q ON q.tenant_id = vm.tenant_id AND q.id = vm.queue_id
         WHERE vm.tenant_id = ${actor.tenantId}::uuid AND vm.archived_at IS NOT NULL
           AND vm.deleted_at IS NULL AND vm.ended_at IS NOT NULL
           AND vm.ended_at <= ${now}::timestamptz
                 - make_interval(days => COALESCE(q.recording_retention_days, 90))`),
    );
    const deleted: string[] = [];
    for (const voicemail of due) {
      if (!voicemail.storage_key.startsWith(`voicemails/${actor.tenantId}/`)) continue;
      await this.storage.deleteObject(voicemail.storage_key);
      const marked = await withTenantDatabaseTransaction(
        this.database,
        actor.tenantId,
        async (transaction) => {
          const result = await transaction.voiceVoicemail.updateMany({
            where: { tenantId: actor.tenantId, id: voicemail.id, deletedAt: null },
            data: { deletedAt: now },
          });
          if (result.count !== 1) return false;
          await transaction.interactionEvent.create({
            data: {
              tenantId: actor.tenantId,
              interactionId: voicemail.interaction_id,
              type: 'interaction.voicemail_deleted',
              payload: {
                voicemailId: voicemail.id,
                reason: 'RETENTION',
                userId: actor.userId,
                retentionRunAt: now.toISOString(),
              },
            },
          });
          return true;
        },
      );
      if (marked) deleted.push(voicemail.id);
    }
    return deleted;
  }

  @Post(':recordingId/legal-holds')
  @GatewayRoles('admin')
  async placeLegalHold(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordingId') recordingId: string,
    @Body() body: LegalHoldBody,
  ) {
    const actor = identity(request);
    const reason = requiredReason(body.reason);
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      const recording = await transaction.recording.findFirst({
        where: { id: requiredIdentifier(recordingId, 'recordingId'), tenantId: actor.tenantId },
        select: { id: true },
      });
      if (!recording) throw new NotFoundException();
      const hold = await transaction.recordingLegalHold.create({
        data: {
          tenantId: actor.tenantId,
          recordingId: recording.id,
          reason,
          placedByUserId: actor.userId,
        },
        select: { id: true },
      });
      await transaction.recordingAuditEvent.create({
        data: {
          tenantId: actor.tenantId,
          recordingId: recording.id,
          actorUserId: actor.userId,
          action: 'LEGAL_HOLD_PLACED',
          reason,
          details: { legalHoldId: hold.id },
        },
      });
      return hold;
    });
  }

  @Delete(':recordingId/legal-holds/:legalHoldId')
  @HttpCode(204)
  @GatewayRoles('admin')
  async releaseLegalHold(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordingId') recordingId: string,
    @Param('legalHoldId') legalHoldId: string,
  ) {
    const actor = identity(request);
    await withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      const hold = await transaction.recordingLegalHold.findFirst({
        where: {
          id: requiredIdentifier(legalHoldId, 'legalHoldId'),
          recordingId: requiredIdentifier(recordingId, 'recordingId'),
          tenantId: actor.tenantId,
          releasedAt: null,
        },
        select: { id: true, recordingId: true },
      });
      if (!hold) throw new NotFoundException();
      const releasedAt = new Date();
      await transaction.recordingLegalHold.update({
        where: { id: hold.id },
        data: { releasedAt, releasedByUserId: actor.userId },
      });
      await transaction.recordingAuditEvent.create({
        data: {
          tenantId: actor.tenantId,
          recordingId: hold.recordingId,
          actorUserId: actor.userId,
          action: 'LEGAL_HOLD_RELEASED',
          details: { legalHoldId: hold.id, releasedAt: releasedAt.toISOString() },
        },
      });
    });
  }

  @Post(':recordingId/playback')
  @GatewayRoles('agent', 'supervisor', 'admin')
  async playback(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordingId') recordingId: string,
    @Body() body: RecordingPlaybackBody,
  ) {
    // #967: when listening through the API with permission checked on every chunk, there must be no presigned URL exit left
    if (this.supervisorPlayback) throw new ForbiddenException({ code: 'PLAYBACK_ACCESS_DENIED' });
    if (typeof body.download !== 'boolean')
      throw new BadRequestException('download must be a boolean');
    const download = body.download;
    const actor = identity(request);
    const recording = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      async (transaction) => {
        const selected = await transaction.recording.findFirst({
          where: {
            id: requiredIdentifier(recordingId, 'recordingId'),
            tenantId: actor.tenantId,
            deletedAt: null,
          },
          select: {
            id: true,
            storageKey: true,
            interaction: {
              select: {
                id: true,
                agentId: true,
                queue: {
                  select: { recordingAgentSelfAccess: true, recordingDownloadAllowed: true },
                },
              },
            },
          },
        });
        if (!selected) throw new NotFoundException();
        const isAdmin = actor.roles.includes('admin');
        const isOwnAgent =
          actor.roles.includes('agent') &&
          selected.interaction.agentId === actor.userId &&
          selected.interaction.queue?.recordingAgentSelfAccess;
        const isTeamSupervisor =
          !isAdmin &&
          !isOwnAgent &&
          (await supervisesHandlingTeam(transaction, actor, selected.interaction.id));
        if (!isAdmin && !isOwnAgent && !isTeamSupervisor) throw new ForbiddenException();
        if (download && !selected.interaction.queue?.recordingDownloadAllowed) {
          await transaction.recordingAuditEvent.create({
            data: {
              tenantId: actor.tenantId,
              recordingId: selected.id,
              actorUserId: actor.userId,
              action: 'DOWNLOAD_DENIED',
              details: { requestedDownload: true },
            },
          });
          return { denied: true as const };
        }
        return {
          denied: false as const,
          recordingId: selected.id,
          storageKey: selected.storageKey,
        };
      },
    );
    if (recording.denied) throw new ForbiddenException('recording download is not permitted');
    const signed = await this.storage.presignPlayback({
      tenantId: actor.tenantId,
      storageKey: recording.storageKey,
      expiresInSeconds: 300,
      download,
    });
    await withTenantDatabaseTransaction(this.database, actor.tenantId, (transaction) =>
      transaction.recordingAuditEvent.create({
        data: {
          tenantId: actor.tenantId,
          recordingId: recording.recordingId,
          actorUserId: actor.userId,
          action: 'PLAYBACK_URL_ISSUED',
          details: {
            expiresAt: signed.expiresAt.toISOString(),
            download,
          },
        },
      }),
    );
    return { url: signed.url, expiresAt: signed.expiresAt.toISOString() };
  }

  @Post(':recordingId/pause')
  @GatewayRoles('agent')
  async pause(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordingId') recordingId: string,
    @Body() body: RecordingControlBody,
  ) {
    return this.control(request, recordingId, requiredReason(body.reason), 'pause');
  }

  @Post(':recordingId/resume')
  @GatewayRoles('agent')
  async resume(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordingId') recordingId: string,
    @Body() body: RecordingControlBody,
  ) {
    return this.control(request, recordingId, requiredReason(body.reason), 'resume');
  }

  /** AM2.4: the Workspace knows the call, not its recording */
  @Post('interactions/:interactionId/pause')
  @GatewayRoles('agent')
  async pauseCall(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body() body: RecordingControlBody,
  ) {
    const recordingId = await this.recordingOf(request, interactionId);
    return this.control(request, recordingId, requiredReason(body.reason), 'pause');
  }

  @Post('interactions/:interactionId/resume')
  @GatewayRoles('agent')
  async resumeCall(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body() body: RecordingControlBody,
  ) {
    const recordingId = await this.recordingOf(request, interactionId);
    return this.control(request, recordingId, requiredReason(body.reason), 'resume');
  }

  private async recordingOf(request: AuthenticatedGatewayRequest, interactionId: string) {
    const actor = identity(request);
    const recording = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      (transaction) =>
        transaction.recording.findFirst({
          where: {
            interactionId: requiredIdentifier(interactionId, 'interactionId'),
            tenantId: actor.tenantId,
            deletedAt: null,
            interaction: { agentId: actor.userId },
          },
          select: { id: true },
        }),
    );
    if (!recording) throw new NotFoundException();
    return recording.id;
  }

  /** Whether telephony has reported the state the Agent asked for. */
  private async confirmed(
    tenantId: string,
    recordingId: string,
    request: number,
    captureState: 'PAUSED' | 'RECORDING',
  ): Promise<boolean> {
    const deadline = Date.now() + CONFIRM_WAIT_MS;
    for (;;) {
      const recording = await withTenantDatabaseTransaction(
        this.database,
        tenantId,
        (transaction) =>
          transaction.recording.findFirst({
            where: { id: recordingId, tenantId },
            select: { captureState: true, captureRequest: true, endedAt: true },
          }),
      );
      if (recording?.captureRequest === request && recording.captureState === captureState)
        return true;
      // a newer request or the end of the call: this one will not be confirmed any more
      if (!recording || recording.endedAt || recording.captureRequest !== request) return false;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_POLL_MS));
    }
  }

  private async control(
    request: AuthenticatedGatewayRequest,
    recordingId: string,
    reason: string,
    operation: 'pause' | 'resume',
  ) {
    const actor = identity(request);
    const changed = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      async (transaction) => {
        const recording = await transaction.recording.findFirst({
          where: {
            id: requiredIdentifier(recordingId, 'recordingId'),
            tenantId: actor.tenantId,
            deletedAt: null,
          },
          select: {
            id: true,
            telephonyPath: true,
            pauseIntervals: true,
            interaction: {
              select: {
                id: true,
                agentId: true,
                externalId: true,
                metadata: true,
                state: true,
                queue: {
                  select: { recordingPauseResumeEnabled: true },
                },
              },
            },
          },
        });
        if (!recording) throw new NotFoundException();
        if (
          recording.interaction.agentId !== actor.userId ||
          recording.interaction.state !== 'ACTIVE' ||
          !recording.interaction.queue?.recordingPauseResumeEnabled
        ) {
          throw new ForbiddenException();
        }
        // only the first segment of a transferred call keeps the UUID as its external id (ADR-043)
        const segment = await transaction.voiceManagedCall.findUnique({
          where: {
            tenantId_interactionId: {
              tenantId: actor.tenantId,
              interactionId: recording.interaction.id,
            },
          },
          select: { callUuid: true },
        });
        // locked, so that two presses do not write over each other
        const [locked] = await transaction.$queryRaw<
          { intervals: Prisma.JsonValue; request: number }[]
        >(Prisma.sql`
          SELECT pause_intervals AS intervals, capture_request AS request FROM recordings
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${recording.id}::uuid FOR UPDATE`);
        const intervals = pauseIntervals(locked!.intervals);
        const last = intervals.at(-1);
        const paused = !!last && !last.endedAt;
        const status = operation === 'pause' ? ('PAUSED' as const) : ('RECORDING' as const);
        const repeated = paused === (operation === 'pause');
        const answer = {
          recordingId: recording.id,
          status,
          request: locked!.request + 1,
          command: telephonyCommand(
            segment?.callUuid ?? recording.interaction.externalId,
            recording.interaction,
            recording.telephonyPath,
            recording.id,
            operation === 'pause' ? 'recording.pause' : 'recording.resume',
          ),
        };
        const pending = { captureState: 'PENDING', captureRequest: answer.request };
        // already asked for: only send it again, for an earlier command that was not confirmed
        if (repeated) {
          await transaction.recording.update({ where: { id: recording.id }, data: pending });
          return answer;
        }
        const now = new Date().toISOString();
        const action = operation === 'pause' ? ('PAUSED' as const) : ('RESUMED' as const);
        const nextIntervals: PauseInterval[] =
          operation === 'pause'
            ? [...intervals, { startedAt: now, actorUserId: actor.userId, pauseReason: reason }]
            : [...intervals.slice(0, -1), { ...last!, endedAt: now, resumeReason: reason }];
        await transaction.recording.update({
          where: { id: recording.id },
          data: {
            pauseIntervals: nextIntervals as unknown as Prisma.InputJsonValue,
            ...pending,
          },
        });
        await transaction.recordingAuditEvent.create({
          data: {
            tenantId: actor.tenantId,
            recordingId: recording.id,
            actorUserId: actor.userId,
            action,
            reason,
            details: { operation, occurredAt: now },
          },
        });
        return answer;
      },
    );
    await this.commandPublisher.publish({ tenantId: actor.tenantId, command: changed.command });
    return {
      recordingId: changed.recordingId,
      /** what was asked for, not what happened: that is `confirmed` */
      status: changed.status,
      request: changed.request,
      /** false: nobody knows whether FreeSWITCH did it; asking again is safe */
      confirmed: await this.confirmed(
        actor.tenantId,
        changed.recordingId,
        changed.request,
        changed.status,
      ),
    };
  }
}
