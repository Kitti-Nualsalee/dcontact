import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@d-contact/db';

export const INTERNAL_CHAT_MEDIA = Symbol('INTERNAL_CHAT_MEDIA');

export const chatFileView = {
  id: true,
  fileName: true,
  contentType: true,
  sizeBytes: true,
  state: true,
} as const satisfies Prisma.InternalChatAttachmentSelect;

export function chatObjectKey(tenantId: string, id: string) {
  return `collab/${tenantId}/${id}`;
}

export async function reserveChatFile(
  tx: Prisma.TransactionClient,
  data: Prisma.InternalChatAttachmentUncheckedCreateInput,
) {
  const { tenantId, sizeBytes } = data;
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('internal_chat_file_quota'), hashtext(${tenantId}))`;
  const binding = await tx.tenantPlanBinding.findUnique({
    where: { tenantId },
    select: { entitlements: true },
  });
  const flags = binding?.entitlements;
  const record = flags && typeof flags === 'object' && !Array.isArray(flags) ? flags : undefined;
  if (record?.module_collab_attachments === false) throw new ForbiddenException();
  const limit = record?.quota_collab_storage_gb;
  // a fractional plan size (0.5 GB) counts as set; a missing or invalid one falls back to 5 GB
  const maxBytes = Math.floor(
    (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? limit : 5) * 1_000_000_000,
  );
  await tx.$queryRaw`SELECT set_config('app.chat_maintenance', 'on', true)`;
  const used = await tx.internalChatAttachment.aggregate({
    where: { tenantId },
    _sum: { sizeBytes: true },
  });
  await tx.$queryRaw`SELECT set_config('app.chat_maintenance', '', true)`;
  if ((used._sum.sizeBytes ?? 0) + sizeBytes > maxBytes)
    throw new ConflictException({ code: 'CHAT_STORAGE_QUOTA' });
  await tx.internalChatAttachment.create({ data });
}

export async function attachMessageFiles(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    uploaderId: string;
    scopeId: string;
    teamMessage: boolean;
    ids: string[];
    messageId: string;
    fresh: boolean;
    sentAt: Date;
  },
) {
  const { tenantId, uploaderId, teamMessage, scopeId, messageId, ids, fresh, sentAt } = input;
  const base = { tenantId, uploaderId, teamMessage, scopeId };
  if (fresh && ids.length) {
    const changed = await tx.internalChatAttachment.updateMany({
      where: {
        ...base,
        id: { in: ids },
        messageId: null,
        expiresAt: { gt: new Date() },
        state: { in: ['PENDING_SCAN', 'READY'] },
      },
      data: { messageId, expiresAt: new Date(sentAt.getTime() + 180 * 86_400_000) },
    });
    if (changed.count !== ids.length)
      throw new ConflictException({ code: 'CHAT_ATTACHMENT_UNAVAILABLE' });
  }
  const files = await tx.internalChatAttachment.findMany({
    where: { ...base, messageId },
    select: chatFileView,
    orderBy: { id: 'asc' },
  });
  if (files.length !== ids.length || files.some((file) => !ids.includes(file.id)))
    throw new ConflictException({ code: 'CHAT_ATTACHMENT_UNAVAILABLE' });
  return files;
}

export function auditChatAttachment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  actorId: string,
  attachmentId: string,
  action: 'UPLOAD' | 'DOWNLOAD' | 'PREVIEW',
  requestIp: string | undefined,
) {
  return tx.$executeRaw`
    INSERT INTO ic_attachment_audit (tenant_id, id, actor_id, attachment_id, action, request_ip)
    VALUES (${tenantId}::uuid, ${randomUUID()}::uuid, ${actorId}::uuid, ${attachmentId}::uuid, ${action}, ${requestIp ?? null})`;
}
