import { useEffect, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Badge } from '@d-contact/ui-react';
import type { SupervisorSnapshot } from './supervisor-api.js';

type Held = NonNullable<SupervisorSnapshot['held']>[number];
type Translate = ReturnType<typeof useTranslation<'supervisor'>>['t'];

/** from here a Supervisor should look into it */
const LONG_WAIT_SECONDS = 120;
export const isLongWait = (customer: Held) => customer.heldSeconds >= LONG_WAIT_SECONDS;

const names = (t: Translate, customer: Held) => ({
  agent: customer.agentName ?? t('held.unknownAgent'),
  colleague: customer.colleagueName ?? t('held.unknownAgent'),
  queue: customer.queueName ?? t('held.unknownQueue'),
});
export const heldText = (t: Translate, customer: Held) =>
  t(`held.${customer.stage}`, names(t, customer));

/** m:ss, or h:mm:ss from one hour */
export function waited(seconds: number) {
  const two = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours}:${two(minutes)}` : minutes}:${two(seconds % 60)}`;
}

/** T7 (#1267) the customers a transfer keeps waiting. The wait goes on between two snapshots and when one fails. */
export function HeldCustomers({ customers, total }: { customers: Held[]; total: number }) {
  const { t } = useTranslation('supervisor');
  const [since, setSince] = useState({ customers, seconds: 0 });
  useEffect(() => {
    const started = performance.now();
    const timer = window.setInterval(
      () => setSince({ customers, seconds: Math.floor((performance.now() - started) / 1000) }),
      1_000,
    );
    return () => window.clearInterval(timer);
  }, [customers]);
  const extra = since.customers === customers ? since.seconds : 0;
  return (
    <article className="sv-panel sv-panel-wide">
      <p className="sv-step">{t('held.step')}</p>
      <h2>{t('held.title')}</h2>
      {/* a list that scrolls has to be reachable with the keyboard */}
      <div
        className="sv-held-scroll"
        {...(customers.length > 6
          ? { role: 'region', tabIndex: 0, 'aria-label': t('held.title') }
          : {})}
      >
        <ul className="sv-list" aria-label={t('held.title')}>
          {customers.map((row) => {
            const customer = { ...row, heldSeconds: row.heldSeconds + extra };
            const ofAgent = customer.stage === 'RINGING' || customer.stage === 'TALKING';
            return (
              <li key={customer.id} className="sv-held">
                <strong className="sv-held-time">
                  {t('held.time', { time: waited(customer.heldSeconds) })}
                </strong>
                <span className="sv-row-main">
                  <span>{heldText(t, customer)}</span>
                  {isLongWait(customer) && customer.stage !== 'RETURNING' ? (
                    <small>
                      {t(`held.advice.${ofAgent ? 'AGENT' : 'QUEUE'}`, names(t, customer))}
                    </small>
                  ) : null}
                </span>
                {isLongWait(customer) ? <Badge tone="attention">{t('held.long')}</Badge> : null}
              </li>
            );
          })}
          {customers.length === 0 ? <li className="sv-empty">{t('held.empty')}</li> : null}
        </ul>
      </div>
      {total > customers.length ? (
        <p className="sv-empty">{t('held.more', { shown: customers.length, count: total })}</p>
      ) : null}
    </article>
  );
}
