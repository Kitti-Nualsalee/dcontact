import { FcmPushSender, readFcmServiceAccount } from './fcm-push.js';
import { isPhoneCallLeg } from './phone-call-dispatcher.js';
import { phoneLegEvent } from './phone-call-outcomes.js';
import { isPhoneInboundCall, phoneInboundPark } from './phone-inbound.js';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { resolve } from 'node:path';
import { PrismaClient } from '@d-contact/db';
import { createConsumer, createInMemoryIdempotencyStore, createProducer } from '@d-contact/kafka';
import {
  KAFKA_TOPICS,
  readS3Bucket,
  readS3Configuration,
  resolveFlows,
  type TelephonyCommand,
} from '@d-contact/shared';
import { parseEslEvent } from './esl-event.js';
import { FreeSwitchCommandAdapter } from './freeswitch-command-adapter.js';
import { DatabaseFreeSwitchVoiceTargetResolver } from './freeswitch-voice-target-resolver.js';
import {
  isDeniedAgentDirectOutbound,
  isLoopbackHelperLeg,
  normalizeFreeSwitchEvent,
  type FreeSwitchEvent,
  parkedCallAsCreated,
} from './freeswitch-normalizer.js';
import { E1EslCommandClient } from './e1-esl-command-client.js';
import { ClickToCallReconciler, failedOriginationUuid } from './click-to-call-reconciler.js';
import {
  isManagedOfferLeg,
  isManagedVoiceEnabled,
  KeyedSerialQueue,
  managedEventKey,
  ManagedVoiceTelephony,
  routeManagedCall,
  routeManagedOfferLeg,
  TenantSipDomainDirectory,
} from './managed-voice-telephony.js';
import { readManagedVoiceExternalDialTemplate } from './managed-voice-adapter.js';
import { TelephonyRecordingLifecycle } from './recording-lifecycle.js';
import { S3RecordingArchive } from './s3-recording-archive.js';
import { VoicemailFiles } from './voicemail-archive.js';
import {
  ManagedRecordingTrigger,
  routeManagedOfferLegWithRecording,
  SegmentRecordings,
} from './managed-voice-recording.js';
import { s3PromptReader, VoicePromptFiles } from './voice-prompt-files.js';
import { RecordingCapture } from './recording-capture.js';
import { publishTelephonyCallEvent, RecordingTaskQueue } from './telephony-event-publisher.js';

const host = process.env.FREESWITCH_ESL_HOST ?? '127.0.0.1';
// Docker Compose exposes FreeSWITCH ESL on host port 8022; container-internal ESL remains 8021.
const port = Number(process.env.FREESWITCH_ESL_PORT ?? 8022);
const password = process.env.FREESWITCH_ESL_PASSWORD ?? 'ClueCon';
const nodeId = process.env.TELEPHONY_NODE_ID ?? 'fs-local';
const commandGroupId =
  process.env.TELEPHONY_COMMAND_GROUP_ID ?? `dcontact-telephony-command-${nodeId}-v1`;
const repositoryRoot = resolve(__dirname, '../../..');

/** how long after the start of this process a part of it was ready (#1315) */
const reached = (part: string) =>
  console.error(`[telephony] ${part}`, { uptimeMs: Math.round(process.uptime() * 1000) });

async function main() {
  const database = new PrismaClient();
  const producer = await createProducer(`dcontact-telephony-${nodeId}`);
  // #1123: connect to ESL only once everything that reads the socket is ready (below). FreeSWITCH closes an inbound ESL
  // connection that does not answer auth/request within about 25 seconds
  const socket = new net.Socket();
  let buffer = '';
  let authenticated = false;
  let waiting = false;
  socket.on('error', (error) => {
    // while FreeSWITCH is down this comes every second
    if (authenticated || !waiting) console.error('[telephony] ESL connection error', error);
  });
  const outboundBindingByCallUuid = new Map<
    string,
    { tenantId: string; deliveryId?: string; providerRequestKey?: string }
  >();
  const commandAdapter = new FreeSwitchCommandAdapter(
    {
      command: async (command) => {
        // before auth FreeSWITCH drops it although the socket takes it; rejected, Kafka delivers it again
        if (!authenticated) throw new Error('ESL_NOT_CONNECTED');
        await new Promise<void>((resolve, reject) =>
          socket.write(`${command}\n\n`, (error) => (error ? reject(error) : resolve())),
        );
      },
    },
    process.env.FREESWITCH_SIP_DOMAIN ?? 'dcontact.local',
    nodeId,
    undefined,
    {
      enabled: process.env.OUTBOUND_VOICE_DELIVERY_ENABLED === 'true',
      resolver: new DatabaseFreeSwitchVoiceTargetResolver(database),
      targetDialTemplate: process.env.FREESWITCH_VOICE_TARGET_DIAL_TEMPLATE,
      codecString: process.env.FREESWITCH_VOICE_CODEC_STRING,
    },
  );
  const recordingsDirectory =
    process.env.FREESWITCH_RECORDINGS_DIR ?? '/var/lib/freeswitch/recordings';
  const recordingsHostDirectory =
    process.env.FREESWITCH_RECORDINGS_HOST_DIR ??
    resolve(repositoryRoot, 'infra/docker/data/freeswitch-recordings');
  const recordingLifecycle = new TelephonyRecordingLifecycle(
    database,
    commandAdapter,
    new S3RecordingArchive({
      bucket: readS3Bucket('RECORDINGS'),
      s3: readS3Configuration(),
      telephonyDirectory: recordingsDirectory,
      hostDirectory: recordingsHostDirectory,
    }),
    recordingsDirectory,
  );
  const recordingTasks = new RecordingTaskQueue();
  // #979: multi-tenant managed routing v1 — off by default; when not enabled, everything below stays legacy as before
  const managedDatabaseUrl = process.env.APPLICATION_DATABASE_URL ?? process.env.DATABASE_URL;
  const managedDatabases = isManagedVoiceEnabled()
    ? [0, 1].map(
        () =>
          new PrismaClient(
            managedDatabaseUrl ? { datasources: { db: { url: managedDatabaseUrl } } } : undefined,
          ),
      )
    : [];
  // a broken key turns push off, never the whole of Telephony: calls still ring the devices that are online
  const fcmAccount = (() => {
    try {
      return readFcmServiceAccount(process.env);
    } catch (error) {
      console.error('[telephony] push disabled', error instanceof Error ? error.message : error);
      return undefined;
    }
  })();
  // #1248: voice flows (ADR-042). Prompt files go to a directory FreeSWITCH reads; by default inside the one it
  // already shares with Telephony for recordings
  const voicePrompts =
    isManagedVoiceEnabled() && resolveFlows(process.env)
      ? new VoicePromptFiles({
          reader: s3PromptReader(readS3Configuration(), readS3Bucket('PROMPTS')),
          telephonyDirectory:
            process.env.FREESWITCH_PROMPTS_DIR || `${recordingsDirectory}/voice-prompts`,
          hostDirectory:
            process.env.FREESWITCH_PROMPTS_HOST_DIR ||
            resolve(recordingsHostDirectory, 'voice-prompts'),
          log: (message, error) => console.error(`[telephony] ${message}`, error),
        })
      : undefined;
  // #1372 6c messages of voice flows: written next to the recordings, uploaded under voicemails/ of the same bucket
  const voicemails = voicePrompts
    ? new VoicemailFiles({
        database,
        archive: new S3RecordingArchive({
          bucket: readS3Bucket('RECORDINGS'),
          s3: readS3Configuration(),
          telephonyDirectory: recordingsDirectory,
          hostDirectory: recordingsHostDirectory,
          keyPrefix: 'voicemails',
        }),
        telephonyDirectory: recordingsDirectory,
        hostDirectory: recordingsHostDirectory,
        log: (message, error) => console.error(`[telephony] ${message}`, error ?? ''),
      })
    : undefined;
  if (voicePrompts) {
    const prune = () =>
      void voicePrompts
        .prune()
        .catch((error: unknown) => console.error('[telephony] voice prompt cleanup failed', error));
    prune();
    setInterval(prune, 86_400_000).unref();
  }
  const managed = isManagedVoiceEnabled()
    ? new ManagedVoiceTelephony({
        ...(voicePrompts ? { voicePrompts } : {}),
        ...(voicemails
          ? { voicemailFile: (tenantId: string, id: string) => voicemails.file(tenantId, id) }
          : {}),
        segmentRecordings: new SegmentRecordings({
          database,
          esl: new E1EslCommandClient({ host, port, password }),
          recordings: recordingLifecycle,
          recordingTasks,
          eventId: randomUUID,
          now: () => new Date().toISOString(),
          log: (message, error) => console.error(`[telephony] ${message}`, error),
        }),
        nodeId,
        database: managedDatabases[0],
        dispatchDatabase: managedDatabases[1],
        esl: new E1EslCommandClient({ host, port, password }),
        directory: new TenantSipDomainDirectory(database),
        // #1126: outside numbers of callbacks/preview calls go through Kamailio; absent = internal numbers only
        externalDialTemplate: readManagedVoiceExternalDialTemplate(process.env),
        // #1112 Phone: the same key as the API's, so the decision's number HMAC can be checked
        phoneNumberHashKey: process.env.PHONE_NUMBER_HASH_KEY || undefined,
        tenantBySipDomain: async (sipDomain) =>
          (await database.tenant.findUnique({ where: { sipDomain }, select: { id: true } }))?.id,
        // #1112 (ADR-039 item 6): FCM wakes a mobile D-Phone for a Phone call; no key = no push
        ...(fcmAccount ? { pushSender: new FcmPushSender(fcmAccount) } : {}),
      })
    : undefined;
  const managedRecording = managed
    ? new ManagedRecordingTrigger({
        telephonyNodeId: nodeId,
        eventId: randomUUID,
        now: () => new Date().toISOString(),
      })
    : undefined;
  // #991: managed calls are not sent to Kafka, so only the recording cycle runs (publish is a no-op)
  // A failure of the recording cycle does not break routing and is logged separately from ignored ESL events
  const recordManagedCall = async (source: FreeSwitchEvent, tenantId: string) => {
    try {
      const event = managedRecording?.decide(source, tenantId);
      if (!event) return;
      await publishTelephonyCallEvent(event, {
        recordings: recordingLifecycle,
        recordingTasks,
        publish: async () => {},
        hangupRecordingBudgetMs: 0,
      });
    } catch (error) {
      console.error('[telephony] managed recording failed', {
        eventName: source['Event-Name'],
        callUuid: source['Unique-ID'],
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  let managedSubscriptionReplied = false;
  const recordingCapture = new RecordingCapture(
    database,
    new E1EslCommandClient({ host, port, password }),
  );
  // #1315: not awaited before ESL connects. After a kill the group lets this member in only when the session of the old
  // one has expired (about 30 seconds), and until ESL is back nobody joins a customer with an Agent who has answered.
  // The commands that come this way still wait for the group: of legacy calls, the pause of a recording, and the end of
  // a Phone line or a SIP registration
  const joining = createConsumer<TelephonyCommand>({
    clientId: `dcontact-telephony-${nodeId}`,
    groupId: commandGroupId,
    topics: [KAFKA_TOPICS.TELEPHONY_COMMANDS],
    idempotency: createInMemoryIdempotencyStore(),
    handler: async ({ event }) => {
      const command = event.payload;
      if (
        (command.type === 'recording.pause' || command.type === 'recording.resume') &&
        command.recordingId
      ) {
        if (command.vendor === 'freeswitch' && command.telephonyNodeId === nodeId)
          await recordingCapture.apply(event.tenantId, command.recordingId, command);
        return;
      }
      await commandAdapter.handle(command, event.tenantId, event.occurredAt);
    },
  });
  // #1359: says again what the records of click-to-call missed, from what the line shows
  const clickToCall = new ClickToCallReconciler({
    database,
    nodeId,
    esl: new E1EslCommandClient({ host, port, password }),
    publish: (callEvent) => producer.send(KAFKA_TOPICS.TELEPHONY_EVENTS, callEvent),
    isDropped: (uuid) => commandAdapter.isDropped(uuid),
    isNeverRun: (uuid) => commandAdapter.isNeverRun(uuid),
    log: (message, error) =>
      console.error(`[telephony] ${message}`, {
        error: error instanceof Error ? error.message : String(error),
      }),
  });
  let reconciling = false;
  const reconcileClickToCall = () => {
    if (reconciling || !authenticated) return;
    reconciling = true;
    void clickToCall
      .tick()
      .catch((error: unknown) => console.error('[telephony] click-to-call reconcile failed', error))
      .finally(() => (reconciling = false));
  };
  const clickToCallTimer = setInterval(reconcileClickToCall, 15_000);
  clickToCallTimer.unref();
  const nextFrame = (): { header: string; frame: string } | undefined => {
    const separator = buffer.search(/\r?\n\r?\n/);
    if (separator < 0) return undefined;
    const header = buffer.slice(0, separator);
    const length = Number(/^Content-Length:\s*(\d+)$/im.exec(header)?.[1] ?? 0);
    const separatorLength = buffer.startsWith('\r\n', separator) ? 4 : 2;
    if (buffer.length < separator + separatorLength + length) return undefined;
    const frame = buffer.slice(0, separator + separatorLength + length);
    buffer = buffer.slice(separator + separatorLength + length);
    return { header, frame };
  };
  const handleFrame = async (header: string, frame: string): Promise<void> => {
    if (!authenticated && /auth\/request/i.test(header)) {
      socket.write(`auth ${password}\n\n`);
      return;
    }
    if (
      !authenticated &&
      (/rude-rejection/i.test(header) || /^Reply-Text:\s*-ERR/im.test(header))
    ) {
      // a wrong password or the ACL: waiting does not help, and a restarting container is seen
      console.error('[telephony] FreeSWITCH refused the ESL connection; exiting');
      process.exit(1);
    }
    if (!authenticated && /\+OK accepted/i.test(frame)) {
      authenticated = true;
      reached('FreeSWITCH connected');
      socket.write(
        `events plain CHANNEL_CREATE CHANNEL_PARK${managed ? ' CHANNEL_ANSWER' : ''} CHANNEL_BRIDGE CHANNEL_HANGUP_COMPLETE DTMF DETECTED_SPEECH BACKGROUND_JOB${voicePrompts ? ' PLAYBACK_STOP' : ''}\n\n`,
      );
      return;
    }
    if (
      managed &&
      authenticated &&
      !managedSubscriptionReplied &&
      /Content-Type:\s*command\/reply/i.test(header)
    ) {
      managedSubscriptionReplied = true;
      const subscribed = /Reply-Text:\s*\+OK/i.test(header);
      if (!subscribed) console.error('[telephony] ESL event subscription unconfirmed');
      managed.setSubscribed(subscribed);
      return;
    }
    const parsed = parseEslEvent(frame);
    if (!parsed) return;
    // #1365 the leg of a voice bot belongs to its caller's flow: never a call of its own, nor a recording
    if (typeof parsed.variable_dcontact_bot_call === 'string') {
      await managed?.voiceFlowEvent(parsed).catch((error: unknown) => {
        console.error('[telephony] voice bot leg event failed', error);
      });
      return;
    }
    // #562: a trunk call gets its tenant at park, not at create — any other PARK is not a call event
    const source =
      parsed['Event-Name'] === 'CHANNEL_PARK'
        ? parkedCallAsCreated(
            parsed,
            (callUuid) =>
              outboundBindingByCallUuid.has(callUuid) || managed?.isKnownCall(callUuid) === true,
          )
        : parsed;
    if (!source) return;
    if (source['Event-Name'] === 'BACKGROUND_JOB') {
      const succeeded = typeof source.Body === 'string' && source.Body.startsWith('+OK');
      // #1359: an originate that failed (an unregistered phone) frees the Agent now. The argument holds numbers
      const failed =
        source['Job-Command'] === 'originate' &&
        typeof source.Body === 'string' &&
        source.Body.startsWith('-ERR')
          ? failedOriginationUuid(source['Job-Command-Arg'])
          : undefined;
      if (failed && commandAdapter.originateFailed(failed)) reconcileClickToCall();
      if (
        managed &&
        typeof source['Job-UUID'] === 'string' &&
        typeof source.Body === 'string' &&
        /^(?:\+OK|-ERR)/.test(source.Body)
      )
        managed.backgroundJob(source['Job-UUID'], source.Body);
      if (managed && typeof source['Job-UUID'] === 'string' && typeof source.Body === 'string')
        await managed
          .phoneBackgroundJob(source['Job-UUID'], source.Body)
          .catch((error: unknown) => console.error('[telephony] phone job result failed', error));
      console.error('[telephony] FreeSWITCH background job', {
        jobUuid: source['Job-UUID'],
        ok: succeeded,
        reason: succeeded ? 'accepted' : 'rejected',
      });
      return;
    }
    if (source['Event-Name'] === 'DTMF' || source['Event-Name'] === 'PLAYBACK_STOP') {
      const handled = await managed?.voiceFlowEvent(source).catch((error: unknown) => {
        console.error('[telephony] voice flow event failed', error);
        return true;
      });
      // only flows read the end of a sound; a key of any other call goes on as before
      if (handled || source['Event-Name'] === 'PLAYBACK_STOP') return;
    }
    if (isDeniedAgentDirectOutbound(source) || isLoopbackHelperLeg(source)) return;
    // #1112 step 3: a call to a Phone number rings a user, never a queue. Its park is handled here; any other event
    // of it that is not yet marked as a Phone leg (refused, or hung up before it was marked) is dropped, so it never
    // reaches customer-call routing or Kafka
    const phoneInbound = phoneInboundPark(source as Record<string, unknown>);
    if (
      !phoneInbound &&
      isPhoneInboundCall(source as Record<string, unknown>) &&
      !isPhoneCallLeg(source)
    )
      return;
    if (phoneInbound) {
      // without managed voice nobody answers it: the dialplan's park timeout ends the call
      await managed
        ?.phoneInboundPark(phoneInbound)
        .catch((error: unknown) => console.error('[telephony] phone inbound call failed', error));
      return;
    }
    // #1112 Phone legs are not customer work: no interaction, queue or recording, only the user's Phone history
    if (isPhoneCallLeg(source)) {
      const event = phoneLegEvent(source as Record<string, unknown>);
      if (event && managed) await managed.phoneEvent(event);
      return;
    }
    if (
      process.env.E1_18_VERBOSE &&
      (source.variable_dcontact_delivery_id || source.variable_dcontact_tenant_id)
    ) {
      console.error('[telephony] outbound event binding', {
        eventName: source['Event-Name'],
        callUuid: source['Unique-ID'],
        bridgeUuid: source['Bridge-A-Unique-ID'],
        tenantId: source.variable_dcontact_tenant_id,
        deliveryId: source.variable_dcontact_delivery_id,
        providerRequestKey: source.variable_dcontact_provider_request_key,
      });
    }
    try {
      if (managed && isManagedOfferLeg(source)) {
        await routeManagedOfferLegWithRecording(
          source,
          () => routeManagedOfferLeg(source, managed.routing),
          recordManagedCall,
        );
        return;
      }
      const sipDomain = source.variable_domain_name;
      const sourceCallUuid =
        source['Event-Name'] === 'CHANNEL_BRIDGE' &&
        typeof source['Bridge-A-Unique-ID'] === 'string'
          ? source['Bridge-A-Unique-ID']
          : typeof source['Unique-ID'] === 'string'
            ? source['Unique-ID']
            : undefined;
      const knownBinding = sourceCallUuid
        ? outboundBindingByCallUuid.get(sourceCallUuid)
        : undefined;
      if (knownBinding) {
        source.variable_dcontact_tenant_id ??= knownBinding.tenantId;
        source.variable_dcontact_delivery_id ??= knownBinding.deliveryId;
        source.variable_dcontact_provider_request_key ??= knownBinding.providerRequestKey;
      }
      const outboundTenantId =
        typeof source.variable_dcontact_tenant_id === 'string' &&
        /^[0-9a-f-]{36}$/i.test(source.variable_dcontact_tenant_id)
          ? (
              await database.tenant.findUnique({
                where: { id: source.variable_dcontact_tenant_id },
                select: { id: true },
              })
            )?.id
          : undefined;
      const tenantId =
        outboundTenantId ??
        (typeof sipDomain === 'string'
          ? (
              await database.tenant.findUnique({
                where: { sipDomain },
                select: { id: true },
              })
            )?.id
          : sourceCallUuid
            ? outboundBindingByCallUuid.get(sourceCallUuid)?.tenantId
            : undefined);
      if (!tenantId) return;
      if (managed) {
        const route = await routeManagedCall(source, tenantId, managed.routing);
        if (route !== 'legacy') {
          // 'ignored' must still close the recording if it is a hangup of a call managed holds, even when the runtime failed to process the event
          await recordManagedCall(source, tenantId);
          return;
        }
      }
      const event = normalizeFreeSwitchEvent(source, {
        telephonyNodeId: nodeId,
        resolveTenantId: (domain) => (domain === sipDomain ? tenantId : undefined),
        resolveTenantIdForCall: (callUuid) =>
          outboundBindingByCallUuid.get(callUuid)?.tenantId ?? tenantId,
        eventId: randomUUID,
        now: () => new Date().toISOString(),
      });
      if (event.type === 'call.created' && event.payload.caller === 'anonymous')
        await commandAdapter.hideCaller(event.payload.callUuid);
      await publishTelephonyCallEvent(event, {
        recordings: recordingLifecycle,
        recordingTasks,
        publish: (callEvent) => producer.send(KAFKA_TOPICS.TELEPHONY_EVENTS, callEvent),
      });
      if (event.type === 'call.created') {
        outboundBindingByCallUuid.set(event.payload.callUuid, {
          tenantId: event.tenantId,
          deliveryId: event.payload.deliveryId,
          providerRequestKey: event.payload.providerRequestKey,
        });
      }
      if (event.type === 'call.hangup') outboundBindingByCallUuid.delete(event.payload.callUuid);
    } catch (error) {
      console.error('[telephony] ignored ESL event', error);
    }
  };
  const onData = async (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let next = nextFrame(); next; next = nextFrame())
      await handleFrame(next.header, next.frame);
  };
  let stopping = false;
  // FreeSWITCH is not up yet: ending here would restart this process over and over, each time as one more Kafka member
  // whose session the next one waits for
  socket.on('close', () => {
    if (stopping || authenticated) return;
    buffer = '';
    if (!waiting) console.error('[telephony] waiting for FreeSWITCH, trying every second');
    waiting = true;
    setTimeout(() => {
      if (!stopping) socket.connect({ host, port });
    }, 1_000);
  });
  if (managed) {
    // managed must receive the events of the same call in order (offer before answer before bridge), so they are ordered per call
    // Different calls can still run concurrently, so slow work of a legacy call (audio archive, Kafka) does not block other calls
    const eventQueue = new KeyedSerialQueue((error) =>
      console.error('[telephony] ignored ESL event', error),
    );
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let next = nextFrame(); next; next = nextFrame()) {
        const { header, frame } = next;
        void eventQueue.run(managedEventKey(parseEslEvent(frame)), () =>
          handleFrame(header, frame),
        );
      }
    });
    socket.on('close', () => {
      if (stopping || !authenticated) return;
      stopping = true;
      console.error('[telephony] ESL connection closed; withdrawing managed readiness and exiting');
      void managed.stop().finally(() => process.exit(1));
    });
    managed.start();
  } else {
    socket.on('data', onData);
  }
  socket.connect({ host, port });
  const archiveRetryTimer = setInterval(() => {
    void recordingLifecycle.retryPendingArchives(nodeId).catch((error: unknown) => {
      console.error('[telephony] recording archive retry failed', error);
    });
  }, 5_000);
  archiveRetryTimer.unref();
  const voicemailTimer = voicemails
    ? setInterval(() => {
        void voicemails.upload(nodeId).catch((error: unknown) => {
          console.error('[telephony] voicemail upload failed', error);
        });
      }, 5_000)
    : undefined;
  voicemailTimer?.unref();
  const shutdown = async () => {
    stopping = true;
    clearInterval(archiveRetryTimer);
    if (voicemailTimer) clearInterval(voicemailTimer);
    socket.removeAllListeners('data');
    socket.end();
    await managed?.stop();
    // Pending archive work is retried next time after a restart, so only a short wait is needed
    if (!(await recordingTasks.drain(5_000))) {
      console.error('[telephony] recording tasks still running at shutdown', {
        pending: recordingTasks.size,
      });
    }
    await Promise.all([
      // still joining: leave once in, but do not hold the shutdown for the session of another member
      Promise.race([
        joining.then((consumer) => consumer.disconnect()).catch(() => undefined),
        new Promise((done) => setTimeout(done, 3_000)),
      ]),
      producer.disconnect(),
      database.$disconnect(),
      ...managedDatabases.map((client) => client.$disconnect()),
    ]);
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await joining;
    reached('Kafka commands joined');
  } catch (error) {
    if (stopping) return;
    stopping = true;
    console.error('[telephony] Kafka commands cannot be read; exiting', error);
    await managed?.stop();
    process.exit(1);
  }
}
void main();
