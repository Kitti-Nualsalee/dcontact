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

/** how long a Phone call waits for a woken mobile, out of the 30 seconds the caller hears ringing */
export const PHONE_WAKE_WAIT_MS = 15_000;

export interface PhoneWakeOptions {
  database: PrismaClient;
  sender: PushSender;
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

export class PhoneWake {
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;

  constructor(private readonly options: PhoneWakeOptions) {
    this.waitMs = options.waitMs ?? PHONE_WAKE_WAIT_MS;
    this.pollMs = options.pollMs ?? 500;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
    this.log =
      options.log ?? ((message, detail) => console.error(`[telephony] ${message}`, detail));
  }

  async wake(tenantId: string, userId: string, callId: string): Promise<PhoneWakeResult> {
    const sleeping = await withTenantDatabaseTransaction(
      this.options.database,
      tenantId,
      (tx) => tx.$queryRaw<{ id: string; token: string }[]>`
        SELECT id::text AS id, push_token AS token FROM agent_voice_devices
        WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid AND kind = 'mobile'
          AND revoked_at IS NULL AND push_token IS NOT NULL AND connection_id IS NULL`,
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
    const woken = results.filter(({ result }) => result === 'SENT').map(({ device }) => device.id);
    this.log('phone call wakes mobiles', {
      callId,
      sent: woken.length,
      failed: sleeping.length - woken.length,
    });
    if (!woken.length) return 'NONE';
    const until = this.now() + this.waitMs;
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
      if (!state?.dialing) return 'GONE';
      if (state.ready) return 'READY';
      if (this.now() >= until) return 'TIMEOUT';
      await this.sleep(this.pollMs);
    }
  }
}
