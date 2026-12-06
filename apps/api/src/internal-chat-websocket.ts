import { WebSocket, WebSocketServer } from 'ws';
import { withTenantDatabaseTransaction, type Prisma, type PrismaClient } from '@d-contact/db';
import type { VerifiedWorkspaceIdentity } from '@d-contact/workspace-session';
import { canUseInternalChat, internalChatEnabled } from './internal-chat-access.js';
import type { ChatAudience } from './internal-chat-events.js';
import type { UpgradeRoute } from './workspace-session-websocket.js';

export class InternalChatWebSocket {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  private readonly sessions = new Map<WebSocket, VerifiedWorkspaceIdentity>();

  constructor(
    database: PrismaClient,
    verify: (accessToken: string) => Promise<VerifiedWorkspaceIdentity>,
  ) {
    this.server.on('connection', (socket) => {
      let deadline = setTimeout(() => socket.close(4401, 'Authentication required'), 5_000);
      socket.on('error', () => socket.terminate());
      socket.once('close', () => {
        clearTimeout(deadline);
        this.sessions.delete(socket);
      });
      socket.once('message', async (raw) => {
        try {
          const { accessToken } = JSON.parse(raw.toString()) as { accessToken?: unknown };
          if (typeof accessToken !== 'string' || !accessToken) throw new Error('Token required');
          const identity = await verify(accessToken);
          const permitted = await withTenantDatabaseTransaction(database, identity.tenantId, (tx) =>
            canUseInternalChat(tx, identity.tenantId, identity.userId),
          );
          if (!permitted) {
            socket.close(4403, 'Internal chat unavailable');
            return;
          }
          const remaining = identity.expiresAt.getTime() - Date.now();
          if (socket.readyState !== WebSocket.OPEN || remaining <= 0) {
            socket.close(4401, 'Authentication expired');
            return;
          }
          clearTimeout(deadline);
          deadline = setTimeout(
            () => socket.close(4401, 'Authentication expired'),
            Math.min(remaining, 2_147_483_647),
          );
          this.sessions.set(socket, identity);
          this.invalidate(socket);
        } catch {
          socket.close(4401, 'Authentication required');
        }
      });
    });
  }

  readonly upgrade: UpgradeRoute = (request, socket, head) => {
    if (request.url !== '/api/v1/internal-chat/socket') return false;
    this.server.handleUpgrade(request, socket, head, (client) =>
      this.server.emit('connection', client, request),
    );
    return true;
  };

  async deliver(tx: Prisma.TransactionClient, tenantId: string, target: ChatAudience) {
    const sockets = [...this.sessions].filter(
      ([, identity]) =>
        identity.tenantId === tenantId &&
        identity.expiresAt.getTime() > Date.now() &&
        (target.audience === 'team' || identity.userId === target.audienceId),
    );
    if (!sockets.length) return;
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { lifecycleStatus: true },
    });
    if (tenant?.lifecycleStatus !== 'ACTIVE') return;
    const binding = await tx.tenantPlanBinding.findUnique({
      where: { tenantId },
      select: { entitlements: true },
    });
    if (!binding || !internalChatEnabled(binding.entitlements)) return;
    const active = await tx.user.findMany({
      where: {
        tenantId,
        id: { in: [...new Set(sockets.map(([, identity]) => identity.userId))] },
        isActive: true,
        ...(target.audience === 'team'
          ? {
              teamId: target.audienceId,
              team: { is: { tenantId, isActive: true } },
            }
          : {}),
      },
      select: { id: true },
    });
    const allowed = new Set(active.map((actor) => actor.id));
    for (const [socket, identity] of sockets) {
      if (allowed.has(identity.userId) && identity.expiresAt.getTime() > Date.now())
        this.invalidate(socket);
    }
  }

  private invalidate(socket: WebSocket) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 16_384) {
      socket.terminate();
      return;
    }
    socket.send('{"type":"chat.changed"}');
  }
}
