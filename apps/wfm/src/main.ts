/**
 * #1080 the WFM service process (ADR-008 item 1, owner 29 Nov 2026: split out with adherence). It computes daily
 * adherence for every active tenant every few minutes; the API keeps serving reads and planning in-process.
 *
 * Environment: DATABASE_URL (a role that does not bypass RLS; every tenant runs in its own tenant transaction),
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
    const result = await adherence.computeAll();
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

log({ event: 'wfm.service.started', intervalMs });
void round();
