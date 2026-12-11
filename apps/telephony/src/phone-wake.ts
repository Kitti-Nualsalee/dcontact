import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import type { PushSender } from './fcm-push.js';

/**
 * #1112 (ADR-039 item 6): before a Phone call rings the user's devices, wake the user's mobiles that are in the
 * background: push → the app comes online, gets its Phone line and registers SIP → then the fork is sent, so the
 * mobile is in it. The devices ring as one fork that FreeSWITCH builds once, so a mobile that wakes later would
 * miss the call: every device waits for the wake, at most `waitMs`.
 */

/** NONE = nobody to wake (ring now); READY = a woken mobile registered; TIMEOUT = ring the rest anyway; GONE = the
 * call ended while waiting (the caller hung up): ring nobody */
export type PhoneWakeResult = 'NONE' | 'READY' | 'TIMEOUT' | 'GONE';

/**
 * how long a Phone call waits for a woken mobile before the devices ring for 30 seconds; the caller's park_timeout
 * (60 s, infra/freeswitch pstn.xml) covers both
 */
export const PHONE_WAKE_WAIT_MS = 15_000;
/** DEVICE_HEARTBEAT_TIMEOUT_MS of the device protocol, in seconds */
const STALE_SECONDS = 45;
/** a woken phone rings until the call leaves DIALING; past park_timeout (60 s) and the ring it always has */
const RELEASE_WAIT_MS = 90_000;
const RELEASE_POLL_MS = 1_000;

export interface PhoneWakeOptions {
  database: PrismaClient;
  sender: PushSender;
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** the wait in the background for the call to be answered or end, after which woken phones stop ringing */
  releaseSleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

export class PhoneWake {
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly releaseSleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;

  constructor(private readonly options: PhoneWakeOptions) {
    this.waitMs = options.waitMs ?? PHONE_WAKE_WAIT_MS;
    this.pollMs = options.pollMs ?? 500;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // never keeps the process alive on shutdown
    this.releaseSleep =
      options.releaseSleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
    this.now = options.now ?? (() => Date.now());
    this.log =
      options.log ?? ((message, detail) => console.error(`[telephony] ${message}`, detail));
  }

  /**
   * `callerAlive` asks FreeSWITCH whether the caller is still there: the caller's hangup event waits behind this call
   * in the same per-channel queue, so the database cannot say it yet
   */
  async wake(
    tenantId: string,
    userId: string,
    callId: string,
    callerAlive: () => Promise<boolean>,
  ): Promise<PhoneWakeResult> {
    // the wait counts from the start: a slow FCM must not push the ringing past the caller's park_timeout
    const until = this.now() + this.waitMs;
    const sleeping = await withTenantDatabaseTransaction(
      this.options.database,
      tenantId,
      (tx) => tx.$queryRaw<{ id: string; token: string }[]>`
        SELECT id::text AS id, push_token AS token FROM agent_voice_devices
        WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid AND kind = 'mobile'
          AND revoked_at IS NULL AND push_token IS NOT NULL
          -- a token not reported for a month belongs to a phone nobody opens any more
          AND push_token_updated_at > clock_timestamp() - interval '30 days'
          -- a socket Android froze without closing counts as asleep before the sweep clears it
          AND (connection_id IS NULL OR last_seen_at < clock_timestamp() - ${STALE_SECONDS} * interval '1 second')`,
    );
    if (!sleeping.length) return 'NONE';
    const results = await Promise.all(
      sleeping.map(async (device) => ({
        device,
        result: await this.options.sender
          .phoneCall(device.token, callId)
          .catch(() => 'FAILED' as const),
      })),
    );
    const dead = results
      .filter(({ result }) => result === 'UNREGISTERED')
      .map(({ device }) => device);
    if (dead.length)
      await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (tx) => tx.$executeRaw`
          UPDATE agent_voice_devices SET push_token = NULL, push_token_updated_at = clock_timestamp()
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${dead.map((device) => device.id)}::uuid[])
            AND push_token = ANY(${dead.map((device) => device.token)}::text[])`,
      ).catch((error: unknown) => this.log('dead push tokens not cleared', error));
    const sent = results.filter(({ result }) => result === 'SENT').map(({ device }) => device);
    const woken = sent.map((device) => device.id);
    this.log('phone call wakes mobiles', {
      callId,
      sent: woken.length,
      failed: sleeping.length - woken.length,
    });
    if (!woken.length) return 'NONE';
    // the phones ring until told otherwise; this runs on its own, whatever the wait below returns
    void this.release(
      tenantId,
      callId,
      sent.map((device) => device.token),
    );
    for (;;) {
      const [state] = await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (tx) => tx.$queryRaw<{ dialing: boolean; ready: boolean }[]>`
          SELECT
            EXISTS (SELECT 1 FROM phone_calls WHERE tenant_id = ${tenantId}::uuid AND id = ${callId}::uuid
              AND status = 'DIALING') AS dialing,
            EXISTS (SELECT 1 FROM agent_voice_devices WHERE tenant_id = ${tenantId}::uuid
              AND id = ANY(${woken}::uuid[]) AND revoked_at IS NULL AND connection_id IS NOT NULL
              AND status ->> 'sip' = 'REGISTERED') AS ready`,
      );
      if (!state?.dialing || !(await callerAlive().catch(() => true))) return 'GONE';
      if (state.ready) return 'READY';
      if (this.now() >= until) return 'TIMEOUT';
      await this.sleep(this.pollMs);
    }
  }

  /** waits for the call to leave DIALING (answered anywhere, or over), then stops the woken phones ringing */
  private async release(tenantId: string, callId: string, tokens: string[]): Promise<void> {
    for (let waited = 0; waited < RELEASE_WAIT_MS; waited += RELEASE_POLL_MS) {
      const dialing = await withTenantDatabaseTransaction(
        this.options.database,
        tenantId,
        (tx) => tx.$queryRaw<{ dialing: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM phone_calls WHERE tenant_id = ${tenantId}::uuid
            AND id = ${callId}::uuid AND status = 'DIALING') AS dialing`,
      ).then(
        ([state]) => state?.dialing === true,
        (error: unknown) => {
          // one failed read must not leave a phone ringing: read again next round
          this.log('phone call release read failed', error);
          return true;
        },
      );
      if (!dialing) break;
      await this.releaseSleep(RELEASE_POLL_MS);
    }
    // always sent, even after the wait ran out: a phone that still rings stops
    await Promise.all(
      tokens.map((token) =>
        this.options.sender.phoneCallEnded(token, callId).catch(() => 'FAILED' as const),
      ),
    );
  }
}
