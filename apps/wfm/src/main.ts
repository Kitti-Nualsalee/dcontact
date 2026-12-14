/**
 * #1080 the WFM service process (ADR-008 item 1, owner 29 Nov 2026: split out with adherence). It computes daily
 * adherence for every active tenant every few minutes; the API keeps serving reads and planning in-process.
 * #1202 with `WFM_RTA=on` it also rewrites the live board (`wfm_rta_state`) every few seconds.
 *
 * Environment: DATABASE_URL (the application role, which does not bypass RLS: checked at start),
 * WFM_ADHERENCE_INTERVAL_MS (default 300000), WFM_RTA ("on" or "off", default off),
 * WFM_RTA_INTERVAL_MS (default 15000).
 * #1222 with `WFM_FORECAST=on` it also rolls the work of planning-group queues up into `wfm_interval_stats`
 * every WFM_FORECAST_ROLLUP_MS (default 300000).
 */
import { PrismaClient } from '@d-contact/db';
import { WfmAdherence } from './wfm-adherence.js';
import { WfmForecasting } from './wfm-forecasts.js';
import { WfmRta } from './wfm-rta.js';

function interval(name: string, fallback: number, min: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min)
    throw new Error(`${name} must be an integer of at least ${min}`);
  return value;
}

const intervalMs = interval('WFM_ADHERENCE_INTERVAL_MS', 300_000, 10_000);
const rtaIntervalMs = interval('WFM_RTA_INTERVAL_MS', 15_000, 5_000);
const rtaSwitch = process.env.WFM_RTA ?? 'off';
if (rtaSwitch !== 'on' && rtaSwitch !== 'off') throw new Error('WFM_RTA must be "on" or "off"');
const rtaEnabled = rtaSwitch === 'on';
const forecastSwitch = process.env.WFM_FORECAST ?? 'off';
if (forecastSwitch !== 'on' && forecastSwitch !== 'off')
  throw new Error('WFM_FORECAST must be "on" or "off"');
const forecastEnabled = forecastSwitch === 'on';
const rollupIntervalMs = interval('WFM_FORECAST_ROLLUP_MS', 300_000, 60_000);

const database = new PrismaClient();
const adherence = new WfmAdherence(database);
const rta = new WfmRta(database);
const forecasting = new WfmForecasting(database);
let stopped = false;
const timers: ReturnType<typeof setTimeout>[] = [];

const log = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

function failure(event: string, error: unknown) {
  // the name and driver code only: a message may hold data
  const code = (error as { code?: unknown } | null)?.code;
  log({
    event,
    error: error instanceof Error ? error.name : 'Unknown',
    ...(typeof code === 'string' ? { code } : {}),
  });
}

async function round() {
  const started = Date.now();
  try {
    const result = await adherence.computeAll(log);
    log({ event: 'wfm.adherence.round', ...result, durationMs: Date.now() - started });
  } catch (error) {
    failure('wfm.adherence.round_failed', error);
  }
  if (!stopped) timers.push(setTimeout(() => void round(), intervalMs));
}

/** one tick of the live board; a slow tick simply delays the next, two never overlap */
async function tick() {
  const started = Date.now();
  try {
    const result = await rta.tickAll(log);
    const durationMs = Date.now() - started;
    if (result.failed || durationMs > rtaIntervalMs)
      log({ event: 'wfm.rta.tick', ...result, durationMs });
  } catch (error) {
    failure('wfm.rta.tick_failed', error);
  }
  if (!stopped) timers.push(setTimeout(() => void tick(), rtaIntervalMs));
}

/** #1222 one rollup of interval statistics; a slow one delays the next */
async function rollup() {
  const started = Date.now();
  try {
    const result = await forecasting.rollupAll(log);
    log({ event: 'wfm.forecast.rollup', ...result, durationMs: Date.now() - started });
  } catch (error) {
    failure('wfm.forecast.rollup_failed', error);
  }
  if (!stopped) timers.push(setTimeout(() => void rollup(), rollupIntervalMs));
}

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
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
  log({
    event: 'wfm.service.started',
    intervalMs,
    rta: rtaEnabled,
    rtaIntervalMs,
    forecast: forecastEnabled,
    rollupIntervalMs,
  });
  void round();
  if (rtaEnabled) void tick();
  if (forecastEnabled) void rollup();
}

void start();
