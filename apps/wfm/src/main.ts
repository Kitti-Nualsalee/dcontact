/**
 * #1080 the WFM service process (ADR-008 item 1, owner 29 Nov 2026: split out with adherence). It computes daily
 * adherence for every active tenant every few minutes; the API keeps serving reads and planning in-process.
 *
 * Environment: DATABASE_URL (the application role, which does not bypass RLS: checked at start),
 * WFM_ADHERENCE_INTERVAL_MS (default 300000).
 */
import { PrismaClient } from '@d-contact/db';
import { WfmAdherence } from './wfm-adherence.js';

const intervalMs = Number(process.env.WFM_ADHERENCE_INTERVAL_MS ?? 300_000);
if (!Number.isInteger(intervalMs) || intervalMs < 10_000)
  throw new Error('WFM_ADHERENCE_INTERVAL_MS must be an integer of at least 10000');

const database = new PrismaClient();
const adherence = new WfmAdherence(database);
let stopped = false;
let timer: ReturnType<typeof setTimeout> | undefined;

const log = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

async function round() {
  const started = Date.now();
  try {
    const result = await adherence.computeAll(log);
    log({ event: 'wfm.adherence.round', ...result, durationMs: Date.now() - started });
  } catch (error) {
    // the name and driver code only: a message may hold data
    const code = (error as { code?: unknown } | null)?.code;
    log({
      event: 'wfm.adherence.round_failed',
      error: error instanceof Error ? error.name : 'Unknown',
      ...(typeof code === 'string' ? { code } : {}),
    });
  }
  if (!stopped) timer = setTimeout(() => void round(), intervalMs);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    void database.$disconnect().finally(() => process.exit(0));
  });

/**
 * Tenant isolation of this service rests on RLS (every tenant runs under its own tenant context). A role that is
 * a superuser or bypasses RLS would read every tenant's shifts at once, so the service refuses to start with one.
 */
async function start() {
  const [role] = await database.$queryRaw<{ bypass: boolean }[]>`
    SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`;
  if (role?.bypass !== false) {
    log({ event: 'wfm.service.refused', reason: 'DATABASE_ROLE_BYPASSES_RLS' });
    await database.$disconnect();
    process.exit(1);
  }
  log({ event: 'wfm.service.started', intervalMs });
  void round();
}

void start();
