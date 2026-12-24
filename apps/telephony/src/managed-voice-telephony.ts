import type { PushSender } from './fcm-push.js';
import { PhoneWake } from './phone-wake.js';
import { PhoneCallDispatcher } from './phone-call-dispatcher.js';
import { PhoneCallOutcomes, type PhoneLegEvent } from './phone-call-outcomes.js';
import { PhoneInbound, type PhoneInboundPark } from './phone-inbound.js';
import { inboundBlock, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  ManagedVoiceRuntime,
  type ManagedVoiceFlowCall,
  type ManagedVoiceDirectCommand,
  type ManagedVoiceEvent,
} from '@d-contact/router';
import type { FreeSwitchEvent } from './freeswitch-normalizer.js';
import {
  FreeSwitchManagedVoiceAdapter,
  type ManagedVoiceEslTransport,
  type ManagedVoiceSipDomainPurpose,
} from './managed-voice-adapter.js';
import type { SegmentRecordings } from './managed-voice-recording.js';
import { runManagedVoiceDue, runManagedVoiceReadiness } from './managed-voice-due.js';
import { normalizeManagedVoiceEvent } from './managed-voice-events.js';
import {
  normalizeVoiceFlowEvent,
  VoiceFlowLine,
  type VoiceFlowPromptSource,
} from './voice-flow-line.js';

/**
 * #979: managed routing v1 in the main telephony (`main.ts`), multi-tenant
 *
 * Enabled only with `TELEPHONY_MANAGED_VOICE_ENABLED=true`; if it is not set, `main.ts` works as legacy as before.
 * Wiring follows the `e1-sandbox-main.ts` model (heartbeat/readiness, tick, dispatch, background job)
 * but uses the SIP domain of each tenant (`tenants.sip_domain`) instead of the single `FREESWITCH_SIP_DOMAIN` value
 */
export function isManagedVoiceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TELEPHONY_MANAGED_VOICE_ENABLED === 'true';
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TenantSipDomainSource {
  tenant: {
    findMany(args: {
      where: { lifecycleStatus: 'ACTIVE' };
      select: { id: true; sipDomain: true };
    }): Promise<{ id: string; sipDomain: string }[]>;
    findUnique(args: {
      where: { id: string };
      select: { sipDomain: true; lifecycleStatus: true };
    }): Promise<{ sipDomain: string; lifecycleStatus: string } | null>;
  };
}

/**
 * The SIP domain of a tenant from `tenants.sip_domain`, cached briefly so it is not queried on every command.
 * originate works only for an ACTIVE tenant, while the channel check (bind) uses the domain even when the tenant is suspended
 * so cleanup commands of stuck calls still work
 */
export class TenantSipDomainDirectory {
  private readonly cache = new Map<
    string,
    { sipDomain: string | undefined; active: boolean; expiresAt: number }
  >();

  constructor(
    private readonly database: TenantSipDomainSource,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  async activeTenantIds(): Promise<string[]> {
    const tenants = await this.database.tenant.findMany({
      where: { lifecycleStatus: 'ACTIVE' },
      select: { id: true, sipDomain: true },
    });
    const expiresAt = this.now() + this.ttlMs;
    for (const tenant of tenants)
      this.cache.set(tenant.id, { sipDomain: tenant.sipDomain, active: true, expiresAt });
    return tenants.map((tenant) => tenant.id);
  }

  async sipDomain(
    tenantId: string,
    purpose: ManagedVoiceSipDomainPurpose = 'originate',
  ): Promise<string | undefined> {
    let entry = this.cache.get(tenantId);
    if (!entry || entry.expiresAt <= this.now()) {
      if (!uuidPattern.test(tenantId)) return undefined;
      const tenant = await this.database.tenant.findUnique({
        where: { id: tenantId },
        select: { sipDomain: true, lifecycleStatus: true },
      });
      entry = {
        sipDomain: tenant?.sipDomain,
        active: tenant?.lifecycleStatus === 'ACTIVE',
        expiresAt: this.now() + this.ttlMs,
      };
      this.cache.set(tenantId, entry);
    }
    return purpose === 'bind' || entry.active ? entry.sipDomain : undefined;
  }
}

/**
 * #1129: a tenant's outside dialing (`tenant_outbound_voice_settings`, set by the platform operator), read in the
 * tenant's own transaction. Undefined = off or no caller ID: outside numbers are refused. Only an "on" answer is
 * cached, briefly: turning a tenant on takes effect at once, turning it off within the TTL (the Dialer already
 * refuses new calls at once)
 */
export class TenantOutboundVoiceDirectory {
  private readonly cache = new Map<
    string,
    {
      value: { callerId: string; allowedCountryCodes: readonly string[] } | undefined;
      expiresAt: number;
    }
  >();

  constructor(
    private readonly database: PrismaClient,
    private readonly ttlMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  async settings(
    tenantId: string,
  ): Promise<{ callerId: string; allowedCountryCodes: readonly string[] } | undefined> {
    const cached = this.cache.get(tenantId);
    if (cached && cached.expiresAt > this.now()) return cached.value;
    if (!uuidPattern.test(tenantId)) return undefined;
    const row = await withTenantDatabaseTransaction(this.database, tenantId, (transaction) =>
      transaction.tenantOutboundVoiceSettings.findFirst({
        where: { tenantId },
        select: { enabled: true, callerId: true, allowedCountryCodes: true },
      }),
    );
    const value =
      row?.enabled && row.callerId
        ? { callerId: row.callerId, allowedCountryCodes: row.allowedCountryCodes }
        : undefined;
    if (value) this.cache.set(tenantId, { value, expiresAt: this.now() + this.ttlMs });
    else this.cache.delete(tenantId);
    return value;
  }
}

/**
 * A queue that orders work per key: the same key runs one job at a time in order, different keys run concurrently.
 * main.ts uses it to order events of the same call (managed must get offer → answer → bridge → hangup in order)
 * without letting slow work of one call (e.g. the audio archive of a legacy call, or a slow Kafka) block other calls
 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly onError: (error: unknown) => void) {}

  run(key: string, work: () => Promise<void>): Promise<void> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(work).catch(this.onError);
    this.tails.set(key, next);
    void next.then(() => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
    return next;
  }

  get size() {
    return this.tails.size;
  }
}

/** The event key: the customer-side call (a managed Agent leg has `dcontact_call_uuid` pointing at the customer call) */
export function managedEventKey(event: FreeSwitchEvent | undefined): string {
  if (!event) return 'control';
  if (event['Event-Name'] === 'BACKGROUND_JOB') return 'background-job';
  return callerUuid(event) ?? 'control';
}

export type ManagedVoiceRoute = 'managed' | 'legacy' | 'ignored';

export interface ManagedVoiceRouting {
  nodeId: string;
  /** The customer-side call (A-leg) that the managed runtime holds */
  calls: Set<string>;
  handle(event: ManagedVoiceEvent): Promise<unknown>;
  onError(error: unknown): void;
  /**
   * Called when the runtime did not take a new call: `call.created` failed on both attempts, or it returned no call
   * (e.g. the destination is inactive or not in this node's `destination_pool`). Returns true when the destination
   * belongs to a managed v1 queue and the caller was hung up: legacy rejects such calls (`VOICE_CONFIG_V1_REQUIRED`)
   * and the caller would stay parked with no wait limit. Returns false (or throws) to keep the call on legacy as before
   */
  rejectUnroutedCall?(event: ManagedVoiceEvent): Promise<boolean>;
  /**
   * Customer calls hung up by `rejectUnroutedCall`: their later events (PARK, HANGUP) are ignored so a PARK is not
   * turned into another `call.created` for a channel that is already being killed
   */
  rejected?: Set<string>;
}

const rejectedCallsLimit = 1000;
/** Once FreeSWITCH is there after a start, the phones that rang are read before any offer is timed out, for this long */
const RINGING_HOLD_MS = 30_000;

/** A leg the managed runtime originates to an Agent (B-leg) always has `dcontact_offer_id`; it must not be sent to legacy */
export function isManagedOfferLeg(source: FreeSwitchEvent): boolean {
  return typeof source.variable_dcontact_offer_id === 'string';
}

function callerUuid(source: FreeSwitchEvent): string | undefined {
  const value =
    source.variable_dcontact_call_uuid ??
    (source['Event-Name'] === 'CHANNEL_BRIDGE'
      ? source['Bridge-A-Unique-ID']
      : source['Unique-ID']);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Events with an offer: the B-leg and the A-leg after the adapter sets the offer before bridge
 * Uses the tenant the adapter set on the channel at originate/bindCaller
 */
export async function routeManagedOfferLeg(
  source: FreeSwitchEvent,
  routing: ManagedVoiceRouting,
): Promise<ManagedVoiceRoute> {
  const tenantId = source.variable_dcontact_tenant_id;
  if (typeof tenantId !== 'string' || !uuidPattern.test(tenantId)) return 'ignored';
  const event = normalizeManagedVoiceEvent(source, tenantId, routing.nodeId);
  if (event) {
    try {
      await routing.handle(event);
    } finally {
      if (event.type === 'call.hangup' && !event.offerId) routing.calls.delete(event.callUuid);
    }
  }
  return 'managed';
}

/**
 * Splits events of the customer-side call: the managed runtime takes calls whose destination number is bound to a managed v1 queue.
 * The rest (legacy queues, outbound delivery, DTMF of legacy calls) goes back to the legacy router via Kafka as before.
 * If the managed runtime fails on an unknown call, legacy continues, so existing queues are not broken by managed
 */
export async function routeManagedCall(
  source: FreeSwitchEvent,
  tenantId: string,
  routing: ManagedVoiceRouting,
): Promise<ManagedVoiceRoute> {
  if (source.variable_dcontact_delivery_id !== undefined) return 'legacy';
  const callUuid = callerUuid(source);
  if (callUuid !== undefined && routing.rejected?.has(callUuid)) {
    if (source['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' && source['Unique-ID'] === callUuid)
      routing.rejected.delete(callUuid);
    return 'ignored';
  }
  const known = callUuid !== undefined && routing.calls.has(callUuid);
  let event: ManagedVoiceEvent | undefined;
  let handled: unknown = null;
  try {
    event = normalizeManagedVoiceEvent(source, tenantId, routing.nodeId);
    if (event) {
      try {
        handled = await routing.handle(event);
      } catch (error) {
        // A new call that went the wrong way never comes back to managed (the next PARK is not converted to CREATE), so retry once
        if (event.type !== 'call.created') throw error;
        routing.onError(error);
        handled = await routing.handle(event);
      }
    }
  } catch (error) {
    routing.onError(error);
    if (!known && event?.type === 'call.created' && (await rejectUnroutedCall(event, routing)))
      return 'ignored';
    if (
      known &&
      source['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' &&
      source['Unique-ID'] === callUuid
    )
      routing.calls.delete(callUuid);
    return known ? 'ignored' : 'legacy';
  }
  if (event && handled) {
    if (event.type === 'call.hangup') routing.calls.delete(event.callUuid);
    else routing.calls.add(event.callUuid);
    return 'managed';
  }
  if (!known && event?.type === 'call.created' && (await rejectUnroutedCall(event, routing)))
    return 'ignored';
  if (known) {
    if (source['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' && source['Unique-ID'] === callUuid)
      routing.calls.delete(callUuid);
    return 'ignored';
  }
  // legacy did not subscribe to CHANNEL_ANSWER before — it is there because managed must know that the Agent accepted the offer
  if (source['Event-Name'] === 'CHANNEL_ANSWER') return 'ignored';
  return 'legacy';
}

async function rejectUnroutedCall(
  event: ManagedVoiceEvent,
  routing: ManagedVoiceRouting,
): Promise<boolean> {
  if (!routing.rejectUnroutedCall) return false;
  try {
    if (!(await routing.rejectUnroutedCall(event))) return false;
    if (routing.rejected) {
      if (routing.rejected.size >= rejectedCallsLimit)
        routing.rejected.delete(routing.rejected.values().next().value!);
      routing.rejected.add(event.callUuid);
    }
    return true;
  } catch (error) {
    routing.onError(error);
    return false;
  }
}

export interface ManagedVoiceTelephonyOptions {
  nodeId: string;
  database: PrismaClient;
  dispatchDatabase: PrismaClient;
  esl: ManagedVoiceEslTransport;
  directory: TenantSipDomainDirectory;
  /**
   * #1126: dial string of the Kamailio route for outside numbers (`{number}`); absent = callbacks and preview
   * calls dial internal numbers only. #1129: the caller ID and countries come from the tenant's settings
   */
  externalDialTemplate?: string;
  /** #1112 Phone (ADR-040): key of the number HMAC; absent (or no external route) = no Phone calls */
  phoneNumberHashKey?: string;
  /** #1112 step 3: the tenant of a SIP domain, for calls to a Phone number */
  tenantBySipDomain?: (sipDomain: string) => Promise<string | undefined>;
  /** #1112 (ADR-039 item 6): sends the push that wakes a mobile D-Phone; absent = mobiles ring only while open */
  pushSender?: PushSender;
  /** #1248: prompt files of voice flows; absent = flows are off and bound numbers go straight to their queue */
  voicePrompts?: VoiceFlowPromptSource;
  /** #1372 6c where a caller's message is written; absent = VOICEMAIL steps fail on this node */
  voicemailFile?: (tenantId: string, voicemailId: string) => Promise<string>;
  /** #1267: the recording of each Agent of a transferred call. Absent = nothing is recorded on this node */
  segmentRecordings?: Pick<SegmentRecordings, 'close' | 'pause' | 'resume' | 'start'>;
  log?: (message: string, error?: unknown) => void;
  /** for tests: how long offers wait for phones that cannot be read */
  ringingHoldMs?: number;
}

/** Heartbeat/tick/dispatch of the managed runtime for every ACTIVE tenant on this node */
export class ManagedVoiceTelephony {
  readonly calls = new Set<string>();
  readonly rejectedCalls = new Set<string>();
  private readonly adapter: FreeSwitchManagedVoiceAdapter;
  private readonly phone?: PhoneCallDispatcher;
  private readonly phoneOutcomes?: PhoneCallOutcomes;
  private readonly phoneInbound?: PhoneInbound;
  private readonly runtime: ManagedVoiceRuntime;
  private readonly tenants = new Set<string>();
  private readonly backgroundJobs = new Map<string, string>();
  /** #1248: calls in a voice flow (or handed over by one), whose keys and sounds the runtime reads */
  private readonly flowCalls = new Map<string, ManagedVoiceFlowCall>();
  /** the line of voice flows; undefined without voice prompts */
  private readonly flowLine?: VoiceFlowLine;
  /** flow calls found after a restart that were not checked against FreeSWITCH yet */
  private recoverable: ManagedVoiceFlowCall[] = [];
  /** tenants whose ringing phones were read since the start; until then their offers are not timed out */
  private readonly ringingRead = new Set<string>();
  private firstSubscribedAt?: number;
  private readonly unreadRinging = new Set<string>();
  private readonly failedCommands = new Map<string, string>();
  private readonly log: (message: string, error?: unknown) => void;
  private subscribed = false;
  private portReady = false;
  private timers: NodeJS.Timeout[] = [];
  private tasks: Promise<void>[] = [Promise.resolve(), Promise.resolve(), Promise.resolve()];
  private busy = [false, false, false];

  constructor(private readonly options: ManagedVoiceTelephonyOptions) {
    this.log =
      options.log ?? ((message, ...error) => console.error(`[telephony] ${message}`, ...error));
    const outbound = new TenantOutboundVoiceDirectory(options.database);
    this.adapter = new FreeSwitchManagedVoiceAdapter(
      options.esl,
      options.nodeId,
      (tenantId, purpose) => options.directory.sipDomain(tenantId, purpose),
      options.externalDialTemplate
        ? {
            dialTemplate: options.externalDialTemplate,
            settings: (tenantId) => outbound.settings(tenantId),
          }
        : undefined,
    );
    if (options.phoneNumberHashKey && options.externalDialTemplate)
      this.phone = new PhoneCallDispatcher({
        database: options.database,
        esl: options.esl,
        nodeId: options.nodeId,
        numberHashKey: options.phoneNumberHashKey,
        dialTemplate: options.externalDialTemplate,
        sipDomain: (tenantId) => options.directory.sipDomain(tenantId, 'originate'),
        outbound: (tenantId) => outbound.settings(tenantId),
        log: (message, detail) => this.log(message, detail),
        originateFailed: (tenantId, callId, cause) =>
          this.phoneOutcomes?.originateError(tenantId, callId, cause) ?? Promise.resolve(),
      });
    // Phone is on for this node when it has the number key; inbound calls need no outside route
    if (options.phoneNumberHashKey)
      this.phoneOutcomes = new PhoneCallOutcomes({
        database: options.database,
        esl: options.esl,
        nodeId: options.nodeId,
        log: (message, detail) => this.log(message, detail),
      });
    if (this.phoneOutcomes && options.tenantBySipDomain)
      this.phoneInbound = new PhoneInbound({
        database: options.database,
        esl: options.esl,
        nodeId: options.nodeId,
        tenantBySipDomain: options.tenantBySipDomain,
        ...(options.pushSender
          ? {
              wake: new PhoneWake({
                database: options.database,
                sender: options.pushSender,
                log: (message, detail) => this.log(message, detail),
              }),
            }
          : {}),
        log: (message, detail) => this.log(message, detail),
      });
    if (this.phoneInbound)
      this.phoneInbound.onEarlyResult = (job, body) => this.phoneInboundResult(job, body);
    this.runtime = new ManagedVoiceRuntime(
      options.database,
      {
        readback: async (command: ManagedVoiceDirectCommand) => {
          if (!this.portReady) throw new Error('MANAGED_VOICE_PORT_UNAVAILABLE');
          return this.adapter.readback(command);
        },
        execute: async (command: ManagedVoiceDirectCommand) => {
          if (!this.portReady) throw new Error('MANAGED_VOICE_PORT_UNAVAILABLE');
          try {
            await this.adapter.bindCaller(command.tenantId, command.callUuid);
            return await this.perform(command);
          } catch (error) {
            // the runtime keeps only DIRECT_PORT_UNCONFIRMED, so log the real cause once per command
            const reason = error instanceof Error ? error.message : String(error);
            if (this.failedCommands.get(command.commandId) !== reason) {
              if (this.failedCommands.size >= 1000)
                this.failedCommands.delete(this.failedCommands.keys().next().value!);
              this.failedCommands.set(command.commandId, reason);
              this.log(`managed command ${command.type} ${command.commandId} unconfirmed`, reason);
            }
            throw error;
          }
        },
      },
      options.dispatchDatabase,
      (this.flowLine = options.voicePrompts
        ? new VoiceFlowLine({
            esl: options.esl,
            prompts: options.voicePrompts,
            bindCaller: (tenantId, callUuid) => this.adapter.bindCaller(tenantId, callUuid),
            botRoute: (tenantId, number) => this.adapter.botRoute(tenantId, number),
            ...(options.voicemailFile ? { voicemailFile: options.voicemailFile } : {}),
            log: (message, error) => this.log(message, error),
          })
        : undefined),
      (message, error) => this.log(message, error),
    );
  }

  /** Sends the command, with what a transfer does to the recording of each Agent (#1267) */
  private async perform(command: ManagedVoiceDirectCommand) {
    const { tenantId, telephonyNodeId, callUuid, type } = command;
    const call = { tenantId, telephonyNodeId, callUuid };
    const recordings = this.options.segmentRecordings;
    if (type === 'transfer.hold' && command.consult) await recordings?.pause(call);
    const answer = await this.adapter.execute(command);
    if (type === 'transfer.hold' && answer.customer === 'HELD') {
      this.calls.add(callUuid);
      this.flowCalls.set(callUuid, call);
      // the next Agent must not be in the file of the first one, whose work the Router ends after this returns
      if (!command.consult) await recordings?.close(call);
    }
    if (!answer.confirmed) return answer;
    if (type === 'call.bridge' && command.takenOver) await recordings?.start(call);
    // back with the first Agent. Also by `call.bridge`: what the Router sends again after a hold that failed
    else if (
      type === 'call.bridge' ||
      (answer.customer === 'WITH_AGENT' && (type === 'transfer.hold' || command.back))
    )
      await recordings?.resume(call);
    // the file that was paused for the consult; its Agent has left the call
    else if (type === 'leg.hangup' && command.consult)
      await recordings?.close(call, command.interactionId);
    return answer;
  }

  get routing(): ManagedVoiceRouting {
    return {
      nodeId: this.options.nodeId,
      calls: this.calls,
      handle: (event) => this.handle(event),
      onError: (error) => this.log('managed event failed', error),
      rejectUnroutedCall: (event) => this.rejectUnroutedCall(event),
      rejected: this.rejectedCalls,
    };
  }

  private async handle(event: ManagedVoiceEvent) {
    const { tenantId, telephonyNodeId, callUuid } = event;
    const result = await this.runtime.handle(event);
    if (event.type === 'call.hangup' && !event.offerId) {
      if (this.flowCalls.delete(callUuid)) await this.flowLine?.callerGone(callUuid);
    } else if (result?.flow) this.flowCalls.set(callUuid, { tenantId, telephonyNodeId, callUuid });
    return result;
  }

  /** #1248: a key or the end of a sound of a call in a voice flow; false = not such an event */
  async voiceFlowEvent(source: FreeSwitchEvent): Promise<boolean> {
    // #1365 an event of a bot's leg belongs to the call the bot was dialled for
    const bot = source.variable_dcontact_bot_call;
    const callUuid = typeof bot === 'string' ? bot : source['Unique-ID'];
    const call = typeof callUuid === 'string' ? this.flowCalls.get(callUuid) : undefined;
    if (!call) {
      // a bot that answers a caller who is gone is hung up: it would wait in park and cost a trunk line
      if (typeof bot === 'string' && source['Event-Name'] === 'CHANNEL_ANSWER') {
        const legUuid = source['Unique-ID'];
        if (typeof legUuid === 'string') await this.flowLine?.strayBot(legUuid);
      }
      return false;
    }
    const event = normalizeVoiceFlowEvent(source, call);
    if (!event) return false;
    if (event.type === 'bot.leg' && event.state === 'ended')
      await this.flowLine?.botEnded(call, event.legUuid);
    await this.runtime.handleFlowEvent(event);
    return true;
  }

  /** Hangs up a new caller whose destination is bound to a managed v1 queue when the runtime did not take the call */
  private async rejectUnroutedCall(event: ManagedVoiceEvent): Promise<boolean> {
    if (!event.destination || !uuidPattern.test(event.callUuid)) return false;
    const destination = event.destination;
    const { managed, blocked } = await withTenantDatabaseTransaction(
      this.options.database,
      event.tenantId,
      async (transaction) => ({
        managed: await transaction.voiceDestination.findFirst({
          where: { tenantId: event.tenantId, destination, queue: { voiceConfigVersion: 1 } },
          select: { id: true },
        }),
        blocked: !!(await inboundBlock(transaction, event.tenantId, event.caller)),
      }),
    );
    if (!managed) return false;
    // #1327: a blocked caller hears a refusal and not a fault that asks to call again
    const reply = await this.options.esl.request(
      `api uuid_kill ${event.callUuid} ${blocked ? 'CALL_REJECTED' : 'NORMAL_TEMPORARY_FAILURE'}`,
    );
    if (!reply.trim().startsWith('+OK')) {
      // -ERR usually means the caller already hung up; if the channel is still there, keep the legacy fallback
      const exists = await this.options.esl.request(`api uuid_exists ${event.callUuid}`);
      if (exists.trim() !== 'false')
        throw new Error(`MANAGED_VOICE_REJECT_KILL_FAILED: ${reply.trim()}`);
      this.log(`managed runtime did not take caller ${event.callUuid}; it was already gone`);
      return true;
    }
    this.log(
      blocked
        ? `caller ${event.callUuid} is on the tenant's block list; refused`
        : `managed runtime did not take caller ${event.callUuid} to a managed number; hung up instead of legacy`,
    );
    return true;
  }

  isKnownCall(callUuid: string): boolean {
    return this.calls.has(callUuid) || this.rejectedCalls.has(callUuid);
  }

  /** Readiness may be announced only after ESL confirms `events plain ...` */
  setSubscribed(subscribed: boolean) {
    this.subscribed = subscribed;
    if (subscribed) this.firstSubscribedAt ??= Date.now();
    if (!subscribed) this.portReady = false;
  }

  /** #1112: an answer or hangup of a Phone leg, for the user's Phone history */
  phoneEvent(event: PhoneLegEvent): Promise<void> {
    return this.phoneOutcomes?.event(event) ?? Promise.resolve();
  }

  /**
   * #1112 step 3: a call parked on a Phone number. Without Phone on this node the caller is refused, so it does not
   * wait in park
   */
  async phoneInboundPark(park: PhoneInboundPark): Promise<void> {
    if (this.phoneInbound) return this.phoneInbound.park(park);
    await this.options.esl.request(`api uuid_kill ${park.callerUuid} UNALLOCATED_NUMBER`);
  }

  /** #1112: the result of a Phone originate; `-ERR` fails the call */
  async phoneBackgroundJob(jobUuid: string, body: string): Promise<void> {
    const inbound = this.phoneInbound?.takeJob(jobUuid);
    if (inbound) return this.phoneInboundResult(inbound, body);
    this.phoneInbound?.rememberResult(jobUuid, body);
    return this.phone?.backgroundJob(jobUuid, body) ?? Promise.resolve();
  }

  private async phoneInboundResult(job: { tenantId: string; callId: string }, body: string) {
    if (body.startsWith('+OK')) return;
    const cause = /^-ERR\s+([A-Z_]{1,64})/.exec(body)?.[1] ?? 'UNKNOWN';
    return this.phoneOutcomes?.originateError(job.tenantId, job.callId, cause);
  }

  /** The result of a managed originate: `+OK …` or `-ERR <cause>` */
  backgroundJob(jobUuid: string, result: string) {
    if (uuidPattern.test(jobUuid)) this.backgroundJobs.set(jobUuid, result);
  }

  /**
   * Reloads the customer calls this node still holds (QUEUED/ASSIGNED/ACTIVE) after a restart, so their DTMF/speech
   * and other events are not sent to legacy (which rejects managed calls) while the set in memory is empty.
   * Runs per ACTIVE tenant under RLS; returns how many calls were restored
   */
  async restoreCalls(): Promise<number> {
    let restored = 0;
    for (const tenantId of await this.activeTenantIds()) {
      const rows = await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (transaction) => transaction.$queryRaw<{ callUuid: string; flow: boolean }[]>`
          SELECT c.call_uuid AS "callUuid",c.flow_phase IS NOT NULL AS flow FROM voice_managed_calls c
          JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
          WHERE c.tenant_id=${tenantId}::uuid AND c.telephony_node_id=${this.options.nodeId}
            AND i.state IN ('QUEUED','ASSIGNED','ACTIVE')`,
      );
      for (const row of rows) {
        const known = this.calls.has(row.callUuid);
        if (!known) restored++;
        this.calls.add(row.callUuid);
        // an event may have put the call in memory first; its caller can still have left while this node was down
        if (!row.flow || this.recoverable.some((call) => call.callUuid === row.callUuid)) continue;
        const call = { tenantId, telephonyNodeId: this.options.nodeId, callUuid: row.callUuid };
        this.flowCalls.set(row.callUuid, call);
        this.recoverable.push(call);
      }
    }
    return restored;
  }

  /** Before the first subscription nothing can be read, and no command that a tick stores could be sent */
  private get ringingHeld(): boolean {
    return (
      this.firstSubscribedAt === undefined ||
      Date.now() - this.firstSubscribedAt < (this.options.ringingHoldMs ?? RINGING_HOLD_MS)
    );
  }

  /**
   * What happened to a phone while this node was away is read once: `portReady` follows the subscription, so FreeSWITCH
   * tells everything after it. A call that cannot be read is tried again until the hold ends, then its offer times out.
   */
  private async recoverRinging() {
    if (!this.ringingHeld) return;
    for (const tenantId of await this.activeTenantIds()) {
      if (this.ringingRead.has(tenantId)) continue;
      try {
        const unread = await this.runtime.recoverRinging(tenantId, this.options.nodeId);
        if (!unread.length) this.ringingRead.add(tenantId);
        for (const { callUuid, error } of unread) {
          if (this.unreadRinging.has(callUuid)) continue;
          this.unreadRinging.add(callUuid);
          this.log(
            `managed ringing call ${callUuid} of tenant ${tenantId} could not be read`,
            error,
          );
        }
      } catch (error) {
        this.log(`managed ringing recovery of tenant ${tenantId} failed`, error);
      }
    }
  }

  private async tick(tenantId: string) {
    if (this.ringingHeld && !this.ringingRead.has(tenantId)) return;
    await this.runtime.tick(tenantId, this.options.nodeId);
  }

  start() {
    const every = (index: number, work: () => Promise<void>) => {
      const timer = setInterval(() => {
        if (this.busy[index]) return;
        this.busy[index] = true;
        this.tasks[index] = work()
          .catch((error: unknown) => this.log('managed background work failed', error))
          .finally(() => {
            this.busy[index] = false;
          });
      }, 1_000);
      timer.unref();
      this.timers.push(timer);
    };
    let restored = false;
    const restore = async () => {
      if (restored) return;
      // tried again every second until it works: without it the keys of calls from before a restart are lost
      const count = await this.restoreCalls();
      restored = true;
      if (count) this.log(`managed calls restored after start: ${count}`);
    };
    every(0, () => this.readiness());
    every(1, () =>
      runManagedVoiceDue({
        // A tenant that was ACTIVE keeps ticking so stuck calls reach their deadline and are hung up even if the tenant is suspended mid-call
        tenantIds: async () => {
          await this.activeTenantIds();
          return [...this.tenants];
        },
        tick: (tenantId) => this.tick(tenantId),
        onError: (error) => this.log('managed due-work failed', error),
      }),
    );
    every(2, () => this.dispatch());
    every(3, restore);
    this.tasks[3] = restore().catch((error: unknown) =>
      this.log('managed call restore failed', error),
    );
  }

  /** Stops the timers, waits for pending work, then withdraws readiness of every tenant at once (without waiting for the TTL) */
  async stop() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.setSubscribed(false);
    await Promise.allSettled(this.tasks);
    await this.clearReadiness();
  }

  private async activeTenantIds() {
    const tenantIds = await this.options.directory.activeTenantIds();
    for (const tenantId of tenantIds) this.tenants.add(tenantId);
    return tenantIds;
  }

  private readiness() {
    return runManagedVoiceReadiness({
      ready: () => (this.subscribed ? this.adapter.ready() : Promise.resolve(false)),
      setPortReady: (ready) => {
        this.portReady = ready && this.subscribed;
      },
      clearReadiness: () => this.clearReadiness(),
      tenantIds: () => this.activeTenantIds(),
      heartbeat: (tenantId) =>
        this.subscribed && this.portReady
          ? this.runtime.heartbeat(tenantId, this.options.nodeId)
          : this.clearReadiness(),
      onError: (error) => this.log('managed readiness failed', error),
    }).catch(async (error: unknown) => {
      this.portReady = false;
      this.log('managed readiness failed', error);
      await this.clearReadiness();
    });
  }

  private async dispatch() {
    if (!this.portReady) return;
    if (this.recoverable.length)
      this.recoverable = await this.runtime.recoverFlowCalls(this.recoverable.splice(0));
    // before any command: a cancel would end the leg of an Agent who has answered
    await this.recoverRinging();
    for (const [jobUuid, result] of [...this.backgroundJobs].slice(0, 4)) {
      await this.adapter.backgroundJob(jobUuid, result);
      this.backgroundJobs.delete(jobUuid);
    }
    for (const event of this.adapter.takeUnreached()) {
      this.log(
        `phone of agent ${event.agentId} not reached for call ${event.callUuid}`,
        event.unreached,
      );
      // if this fails the offer ends at its time, as when the result is lost
      await this.handle(event).catch((error: unknown) =>
        this.log('managed unreached phone failed', error),
      );
    }
    const tenantIds = [...this.tenants];
    for (let offset = 0; offset < tenantIds.length; offset += 4) {
      const results = await Promise.allSettled(
        tenantIds
          .slice(offset, offset + 4)
          .map((tenantId) => this.runtime.flushCommands(tenantId, this.options.nodeId)),
      );
      for (const result of results)
        if (result.status === 'rejected') this.log('managed dispatch failed', result.reason);
    }
    if (!this.phoneOutcomes) return;
    for (const tenantId of tenantIds) {
      try {
        await this.phone?.dispatch(tenantId);
        await this.phoneOutcomes.maintain(tenantId);
      } catch (error) {
        this.log('phone dispatch failed', error);
      }
    }
  }

  async clearReadiness() {
    const nodeId = this.options.nodeId;
    for (const tenantId of this.tenants) {
      await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (transaction) =>
          transaction.$executeRaw`UPDATE voice_managed_runtime_readiness
          SET direct_wired=false,expires_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE tenant_id=${tenantId}::uuid AND telephony_node_id=${nodeId}`,
      ).catch((error: unknown) =>
        this.log('managed readiness clear failed; TTL expiry required', error),
      );
    }
  }
}
