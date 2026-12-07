import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createProducer, type DcProducer } from '@d-contact/kafka';
import { publishChatEvents, startChatEventConsumer } from './internal-chat-events.js';
import { InternalChatWebSocket } from './internal-chat-websocket.js';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { InternalChatMedia } from './internal-chat-media.js';
import { eraseExpiredChatMessages, maintainChatFiles } from './internal-chat-retention.js';
import { test } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { HttpException } from '@nestjs/common';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { InternalChatController } from './internal-chat-api.js';

const appUrl = process.env.APPLICATION_DATABASE_URL;
const seedUrl = process.env.DATABASE_URL;

test(
  'internal chat persists one copy, isolates tenants and participants, and checks active users',
  {
    timeout: 15_000,
    skip:
      !appUrl || !seedUrl ? 'Requires separate PostgreSQL app-role and seed connections' : false,
  },
  async () => {
    const owner = new PrismaClient({ datasourceUrl: seedUrl });
    const app = new PrismaClient({ datasourceUrl: appUrl });
    const tenantId = randomUUID();
    const otherTenant = randomUUID();
    const disabledTenant = randomUUID();
    const teamIds = [randomUUID(), randomUUID()] as const;
    const [supportTeam, otherTeam] = teamIds;
    const [alice, bob, coworker, stranger, disabled] = Array.from({ length: 5 }, () =>
      randomUUID(),
    ) as [string, string, string, string, string];
    const users = [alice, bob, coworker, stranger, disabled];
    const request = (userId: string, tenant = tenantId) =>
      ({
        gatewayIdentity: { tenantId: tenant, userId, roles: ['agent'] },
      }) as unknown as AuthenticatedGatewayRequest;
    const status = (expected: number) => (error: unknown) =>
      error instanceof HttpException && error.getStatus() === expected;

    const sockets: WebSocket[] = [];
    const webSocketHub = new InternalChatWebSocket(app, async (accessToken) => {
      const client =
        accessToken === 'bob'
          ? request(bob)
          : accessToken === 'outsider'
            ? request(stranger, otherTenant)
            : undefined;
      if (!client?.gatewayIdentity) throw new Error('Invalid test token');
      return { ...client.gatewayIdentity, expiresAt: new Date(Date.now() + 60_000) };
    });
    const http = createServer();
    http.on('upgrade', (req, socket, head) => {
      if (!webSocketHub.upgrade(req, socket, head)) socket.destroy();
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    assert(address && typeof address !== 'string');
    const port = address.port;
    async function subscribe(token: string) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/internal-chat/socket`);
      sockets.push(socket);
      const updates: string[] = [];
      socket.on('message', (raw) => updates.push(raw.toString()));
      await once(socket, 'open');
      const ready = once(socket, 'message');
      socket.send(JSON.stringify({ accessToken: token, tenantId: otherTenant }));
      await ready;
      return updates;
    }

    try {
      const [role] = await app.$queryRaw<{ bypass: boolean }[]>`
      SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`;
      assert.equal(role?.bypass, false);
      for (const id of [tenantId, otherTenant, disabledTenant]) {
        await owner.tenant.create({ data: { id, name: id, slug: id, sipDomain: `${id}.test` } });
        await owner.tenantPlanBinding.create({
          data: {
            tenantId: id,
            planCode: 'starter',
            planVersion: 1,
            snapshotDigest: 'a'.repeat(64),
            entitlements: { module_collab: id !== disabledTenant },
            provisioningRequestId: randomUUID(),
          },
        });
      }
      for (const id of teamIds) await owner.team.create({ data: { id, name: id, tenantId } });
      await owner.user.createMany({
        data: users.map((id, index) => ({
          id,
          tenantId: index < 3 ? tenantId : index === 3 ? otherTenant : disabledTenant,
          email: `${id}@example.test`,
          displayName: ['Alice Chat', 'Bob Chat', 'Coworker', 'Stranger', 'Disabled'][index]!,
          passwordHash: 'fixture',
          teamId: index < 2 ? supportTeam : index === 2 ? otherTeam : null,
        })),
      });
      const controller = new InternalChatController(app);
      const memberUpdates = await subscribe('bob');
      const strangerUpdates = await subscribe('outsider');
      assert.equal(memberUpdates[0], '{"type":"chat.changed"}');
      const people = await controller.search(request(alice), { query: 'chat' });
      assert.deepEqual(
        people.map((p) => p.id),
        [bob],
      );
      await assert.rejects(
        async () => controller.search(request(disabled, disabledTenant), { query: '' }),
        status(403),
      );
      await assert.rejects(async () => controller.history(request(alice), stranger), status(404));
      await assert.rejects(
        async () =>
          controller.send(request(alice), stranger, { id: randomUUID(), body: 'Private message' }),
        status(404),
      );

      const message = { id: randomUUID(), body: 'Private message' };
      const [first, retried] = await Promise.all([
        controller.send(request(alice), bob, message),
        controller.send(request(alice), bob, message),
      ]);
      assert.deepEqual(first, retried);
      await assert.rejects(
        async () => controller.send(request(alice), coworker, message),
        status(409),
      );
      assert.deepEqual((await controller.history(request(bob), alice)).messages, [first]);
      assert.deepEqual((await controller.history(request(coworker), alice)).messages, []);
      assert.deepEqual(await controller.conversations(request(bob)), [
        { id: alice, displayName: 'Alice Chat', unread: 1 },
      ]);
      await controller.markDirectRead(request(bob), alice, { messages: [first] });
      await controller.markDirectRead(request(bob), alice, { messages: [first] });
      assert.deepEqual(await controller.conversations(request(bob)), [
        { id: alice, displayName: 'Alice Chat', unread: 0 },
      ]);
      const missed = await controller.send(request(alice), bob, {
        id: randomUUID(),
        body: 'Still unread',
      });
      assert.notEqual(missed.id, first.id);
      assert.deepEqual(await controller.conversations(request(bob)), [
        { id: alice, displayName: 'Alice Chat', unread: 1 },
      ]);

      const teamDraft = { id: randomUUID(), body: 'Team message' };
      const [teamFirst, teamRetry] = await Promise.all([
        controller.teamSend(request(alice), supportTeam, teamDraft),
        controller.teamSend(request(alice), supportTeam, teamDraft),
      ]);
      assert.deepEqual(teamRetry, teamFirst);
      assert.deepEqual(await controller.teams(request(bob)), [
        { id: supportTeam, displayName: supportTeam, unread: 1 },
      ]);
      assert.deepEqual((await controller.teamHistory(request(bob), supportTeam)).messages, [
        { ...teamFirst, senderName: 'Alice Chat' },
      ]);
      for (const outsider of [request(coworker), request(stranger, otherTenant)]) {
        await assert.rejects(
          async () => controller.teamHistory(outsider, supportTeam),
          status(404),
        );
        await assert.rejects(
          async () => controller.teamSend(outsider, supportTeam, teamDraft),
          status(404),
        );
      }
      await controller.markTeamRead(request(bob), supportTeam, { messages: [teamFirst] });
      assert.deepEqual(await controller.teams(request(bob)), [
        { id: supportTeam, displayName: supportTeam, unread: 0 },
      ]);
      assert.deepEqual(await controller.unread(request(bob)), { count: 1, attachments: false });
      const delivered: string[] = [];
      const success: DcProducer = {
        async send(topic, event) {
          assert.equal(topic, 'dc.collab.events');
          assert.deepEqual(Object.keys(event.payload).sort(), ['audience', 'audienceId']);
          delivered.push(event.eventId);
          const { audience, audienceId } = event.payload;
          assert(audience === 'team' || audience === 'user');
          assert.equal(typeof audienceId, 'string');
          await withTenantDatabaseTransaction(app, event.tenantId, (tx) =>
            webSocketHub.deliver(tx, event.tenantId, {
              audience,
              audienceId: audienceId as string,
            }),
          );
        },
        async disconnect() {},
      };
      await assert.rejects(
        () =>
          publishChatEvents(
            app,
            {
              ...success,
              async send() {
                throw new Error('Broker unavailable');
              },
            },
            tenantId,
          ),
        /Broker unavailable/,
      );
      assert.equal(await owner.internalChatEvent.count({ where: { tenantId } }), 7);
      assert.equal(await publishChatEvents(app, success, tenantId), 7);
      assert.equal(new Set(delivered).size, 7);
      assert.equal(await publishChatEvents(app, success, tenantId), 0);
      for (let retry = 0; memberUpdates.length < 6 && retry < 100; retry += 1) await sleep(10);
      assert.equal(memberUpdates.length, 6);
      assert.equal(strangerUpdates.length, 1);

      await owner.user.update({ where: { id: bob }, data: { teamId: otherTeam } });
      await assert.rejects(
        async () => controller.teamHistory(request(bob), supportTeam),
        status(404),
      );
      await assert.rejects(
        async () => controller.markTeamRead(request(bob), supportTeam, { messages: [teamFirst] }),
        status(404),
      );
      assert.deepEqual(await controller.teams(request(bob)), [
        { id: otherTeam, displayName: otherTeam, unread: 0 },
      ]);
      const formerRoomMessages = await withTenantDatabaseTransaction(app, tenantId, async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.chat_user_id', ${bob}, true)`;
        return tx.internalTeamMessage.count({ where: { teamId: supportTeam } });
      });
      assert.equal(formerRoomMessages, 0);
      await controller.teamSend(request(alice), supportTeam, {
        id: randomUUID(),
        body: 'Former team',
      });
      assert.equal(await publishChatEvents(app, success, tenantId), 1);
      await sleep(100);
      assert.equal(memberUpdates.length, 6);

      const visible = (actor: string, tenant = tenantId) =>
        withTenantDatabaseTransaction(app, tenant, async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.chat_user_id', ${actor}, true)`;
          return tx.internalDirectMessage.count();
        });
      assert.equal(await visible(coworker), 0);
      assert.equal(await visible(alice, otherTenant), 0);
      assert.equal(await visible(alice), 2);
      assert.equal(await app.internalDirectMessage.count(), 0);

      if (process.env.INTERNAL_CHAT_TEST_KAFKA === 'on') {
        const consumer = startChatEventConsumer(app, (tx, targetTenant, audience) =>
          webSocketHub.deliver(tx, targetTenant, audience),
        );
        let producer: DcProducer | undefined;
        try {
          await Promise.race([
            consumer.ready(),
            sleep(5_000, undefined, { ref: false }).then(() => {
              throw new Error('Kafka consumer not ready');
            }),
          ]);
          producer = await createProducer('internal-chat-integration');
          await controller.send(request(alice), bob, { id: randomUUID(), body: 'Through Kafka' });
          assert.equal(await publishChatEvents(app, producer, tenantId), 2);
          for (let retry = 0; memberUpdates.length < 7 && retry < 100; retry += 1) await sleep(10);
          assert.equal(memberUpdates.length, 7);
          assert.equal(strangerUpdates.length, 1);
        } finally {
          await consumer.stop();
          await producer?.disconnect();
        }
      }
      const objects = new Map<string, Uint8Array>();
      const media: InternalChatMedia = {
        origin: 'https://media.example.test',
        async put(key, body) {
          objects.set(key, body);
        },
        async get(key) {
          const bytes = objects.get(key);
          if (!bytes) throw new Error('Missing object');
          return bytes;
        },
        async remove(key) {
          objects.delete(key);
        },
        async scan(bytes) {
          return Buffer.from(bytes).toString() === 'Blocked fixture' ? 'REJECTED' : 'READY';
        },
        sign: (subject, expires) =>
          createHmac('sha256', 'fixture-key').update(`${subject}:${expires}`).digest('hex'),
      };
      const fileController = new InternalChatController(app, media);
      const upload = (value: string, name = 'document.txt') =>
        Object.assign(Readable.from([Buffer.from(value)]), request(alice), {
          headers: { 'content-type': 'application/octet-stream', 'x-chat-file-name': name },
          socket: { remoteAddress: '127.0.0.1' },
        }) as unknown as AuthenticatedGatewayRequest;
      await assert.rejects(
        () => fileController.uploadFile(upload('Text', 'fake.pdf'), 'direct', coworker),
        status(415),
      );
      const clean = await fileController.uploadFile(upload('Project document'), 'direct', coworker);
      assert.equal(clean.state, 'PENDING_SCAN');
      await assert.rejects(() => fileController.grantFile(request(alice), clean.id), status(404));
      const post = { id: randomUUID(), body: '', attachments: [clean.id] };
      const sent = await fileController.send(request(alice), coworker, post);
      assert.equal(sent.attachments?.[0]?.id, clean.id);
      await fileController.send(request(alice), coworker, post);
      await assert.rejects(
        () => fileController.send(request(alice), coworker, { ...post, id: randomUUID() }),
        status(409),
      );
      await assert.rejects(
        () => fileController.grantFile(request(coworker), clean.id),
        status(404),
      );
      await maintainChatFiles(app, media, tenantId);
      await assert.rejects(() => fileController.grantFile(request(bob), clean.id), status(404));
      await assert.rejects(
        () => fileController.grantFile(request(stranger, otherTenant), clean.id),
        status(404),
      );
      const grant = new URL((await fileController.grantFile(request(coworker), clean.id)).url);
      const download = (userId: string) =>
        fileController.downloadFile(
          Object.assign(request(userId), { socket: { remoteAddress: '127.0.0.1' } }),
          clean.id,
          grant.searchParams.get('expires')!,
          grant.searchParams.get('signature')!,
        );
      await assert.rejects(() => download(alice), status(404));
      const response = await download(coworker);
      const downloaded: Buffer[] = [];
      for await (const chunk of response.getStream()) downloaded.push(chunk as Buffer);
      assert.equal(Buffer.concat(downloaded).toString(), 'Project document');
      const rejected = await fileController.uploadFile(
        upload('Blocked fixture'),
        'team',
        supportTeam,
      );
      await fileController.teamSend(request(alice), supportTeam, {
        id: randomUUID(),
        body: '',
        attachments: [rejected.id],
      });
      await maintainChatFiles(app, media, tenantId);
      const room = await fileController.teamHistory(request(alice), supportTeam);
      const withRejected = room.messages.find(
        (message) =>
          'attachments' in message && message.attachments.some((file) => file.id === rejected.id),
      );
      assert.equal(
        withRejected && 'attachments' in withRejected
          ? withRejected.attachments[0]?.state
          : undefined,
        'REJECTED',
      );
      await assert.rejects(
        () => fileController.grantFile(request(alice), rejected.id),
        status(404),
      );

      const old = new Date(Date.now() - 181 * 86_400_000);
      await fileController.markDirectRead(request(coworker), alice, {
        messages: [{ id: post.id, senderId: alice }],
      });
      await owner.internalDirectMessage.updateMany({
        where: { tenantId, clientMessageId: post.id },
        data: { createdAt: old },
      });
      await owner.internalChatAttachment.updateMany({
        where: { tenantId, id: clean.id },
        data: { expiresAt: old },
      });
      assert.equal(await owner.internalChatAttachmentAudit.count({ where: { tenantId } }), 3);
      await owner.internalChatAttachmentAudit.updateMany({
        where: { tenantId, attachmentId: clean.id },
        data: { createdAt: old },
      });
      await eraseExpiredChatMessages(app, tenantId);
      await maintainChatFiles(app, media, tenantId);
      assert.equal(
        await owner.internalDirectMessage.count({ where: { tenantId, clientMessageId: post.id } }),
        0,
      );
      assert.equal(
        await owner.internalMessageRead.count({ where: { tenantId, clientMessageId: post.id } }),
        0,
      );
      assert.equal(
        await owner.internalChatAttachment.count({ where: { tenantId, id: clean.id } }),
        0,
      );
      assert.equal(await owner.internalChatAttachmentAudit.count({ where: { tenantId } }), 1);
      assert.equal(objects.size, 1);

      // A connection that bypasses RLS still keeps a DM file between its two people
      const ownerFiles = new InternalChatController(owner, media);
      const direct = await fileController.uploadFile(upload('Pair only'), 'direct', coworker);
      await fileController.send(request(alice), coworker, {
        id: randomUUID(),
        body: '',
        attachments: [direct.id],
      });
      await maintainChatFiles(app, media, tenantId);
      assert.ok((await ownerFiles.grantFile(request(coworker), direct.id)).url);
      await assert.rejects(() => ownerFiles.grantFile(request(bob), direct.id), status(404));

      // A preview grant opens only a preview, for the two people of the DM, and is audited as one
      const plan = await fileController.uploadFile(
        upload('%PDF-1.7\n%%EOF\n', 'plan.pdf'),
        'direct',
        coworker,
      );
      await fileController.send(request(alice), coworker, {
        id: randomUUID(),
        body: '',
        attachments: [plan.id],
      });
      await assert.rejects(
        () => fileController.grantFile(request(coworker), plan.id, 'preview'),
        status(404),
      );
      await maintainChatFiles(app, media, tenantId);
      await assert.rejects(
        () => fileController.grantFile(request(coworker), direct.id, 'preview'),
        status(415),
      );
      await assert.rejects(
        () => fileController.grantFile(request(bob), plan.id, 'preview'),
        status(404),
      );
      const previewGrant = new URL(
        (await fileController.grantFile(request(coworker), plan.id, 'preview')).url,
      );
      assert.equal(previewGrant.searchParams.get('purpose'), 'preview');
      const openPreview = (userId: string, purpose?: string) =>
        fileController.downloadFile(
          Object.assign(request(userId), { socket: { remoteAddress: '127.0.0.1' } }),
          plan.id,
          previewGrant.searchParams.get('expires')!,
          previewGrant.searchParams.get('signature')!,
          purpose,
        );
      await assert.rejects(() => openPreview(coworker), status(404));
      await assert.rejects(() => openPreview(alice, 'preview'), status(404));
      const downloadGrant = new URL(
        (await fileController.grantFile(request(coworker), plan.id)).url,
      );
      await assert.rejects(
        () =>
          fileController.downloadFile(
            request(coworker),
            plan.id,
            downloadGrant.searchParams.get('expires')!,
            downloadGrant.searchParams.get('signature')!,
            'preview',
          ),
        status(404),
      );
      for (const purpose of ['Preview', '', ['preview', 'preview']])
        await assert.rejects(
          async () => fileController.grantFile(request(coworker), plan.id, purpose),
          status(400),
        );
      const shown = await openPreview(coworker, 'preview');
      assert.equal(shown.getHeaders().type, 'application/octet-stream');
      assert.match(String(shown.getHeaders().disposition), /^attachment;/);
      shown.getStream().resume();
      const seen = await owner.internalChatAttachmentAudit.findMany({
        where: { tenantId, attachmentId: plan.id, actorId: coworker },
      });
      assert.deepEqual(
        seen.map((entry) => entry.action),
        ['PREVIEW'],
      );

      // Someone who left the team cannot open the room's files
      const roomFile = await fileController.uploadFile(
        upload('%PDF-1.7\n%%EOF\n', 'room.pdf'),
        'team',
        supportTeam,
      );
      await fileController.teamSend(request(alice), supportTeam, {
        id: randomUUID(),
        body: '',
        attachments: [roomFile.id],
      });
      await maintainChatFiles(app, media, tenantId);
      assert.ok((await fileController.grantFile(request(alice), roomFile.id)).url);
      await assert.rejects(() => fileController.grantFile(request(bob), roomFile.id));
      assert.ok((await fileController.grantFile(request(alice), roomFile.id, 'preview')).url);
      await assert.rejects(
        () => fileController.grantFile(request(bob), roomFile.id, 'preview'),
        status(404),
      );

      // Only the scan job sets READY or REJECTED
      const staged = await fileController.uploadFile(upload('Staged'), 'direct', coworker);
      await assert.rejects(() =>
        owner.internalChatAttachment.update({
          where: { tenantId_id: { tenantId, id: staged.id } },
          data: { state: 'READY' },
        }),
      );

      // A file over the limit is refused before it is read
      const tooLarge = upload('x');
      tooLarge.headers['content-length'] = '20000001';
      await assert.rejects(
        () => fileController.uploadFile(tooLarge, 'direct', coworker),
        status(413),
      );

      // While the scanner is down a file stays closed and pending, then opens once it answers
      let scannerDown = true;
      const flaky: InternalChatMedia = {
        ...media,
        async scan(bytes) {
          if (scannerDown) throw new Error('Scanner unreachable');
          return media.scan(bytes);
        },
      };
      const waiting = await fileController.uploadFile(upload('Waits for scan'), 'direct', coworker);
      await fileController.send(request(alice), coworker, {
        id: randomUUID(),
        body: '',
        attachments: [waiting.id],
      });
      const due = () =>
        owner.internalChatAttachment.updateMany({
          where: { tenantId, id: waiting.id },
          data: { scanAfter: new Date(0) },
        });
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await due();
        await maintainChatFiles(app, flaky, tenantId);
      }
      const held = await owner.internalChatAttachment.findFirstOrThrow({
        where: { tenantId, id: waiting.id },
      });
      assert.equal(held.state, 'PENDING_SCAN');
      assert.ok(held.scanAttempts >= 8);
      await assert.rejects(
        () => fileController.grantFile(request(coworker), waiting.id),
        status(404),
      );
      scannerDown = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await due();
        await maintainChatFiles(app, flaky, tenantId);
      }
      assert.ok((await fileController.grantFile(request(coworker), waiting.id)).url);

      await owner.user.update({ where: { id: bob }, data: { isActive: false } });
      await assert.rejects(async () => controller.history(request(bob), alice), status(403));
      await assert.rejects(async () => controller.history(request(alice), bob), status(404));
    } finally {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await owner.internalChatAttachmentAudit.deleteMany({ where: { tenantId } });
      await owner.internalChatAttachment.deleteMany({ where: { tenantId } });
      await owner.internalChatEvent.deleteMany({ where: { tenantId } });
      await owner.$executeRaw`DELETE FROM ic_event_inbox WHERE tenant_id = ${tenantId}::uuid`;
      await owner.internalMessageRead.deleteMany({ where: { tenantId } });
      await owner.internalTeamMessage.deleteMany({ where: { tenantId } });
      await owner.internalDirectMessage.deleteMany({ where: { tenantId } });
      await owner.user.deleteMany({ where: { id: { in: users } } });
      await owner.team.deleteMany({ where: { tenantId, id: { in: [...teamIds] } } });
      await owner.tenantPlanBinding.deleteMany({
        where: { tenantId: { in: [tenantId, otherTenant, disabledTenant] } },
      });
      await owner.tenant.deleteMany({
        where: { id: { in: [tenantId, otherTenant, disabledTenant] } },
      });
      await Promise.all([owner.$disconnect(), app.$disconnect()]);
    }
  },
);
