/**
 * #1080 "Adherence" for the team's Supervisor or an Admin: how closely each person followed their published
 * shifts over a range of days (default the last 7), the people furthest off first, and the stretches out of
 * adherence of any day. The numbers are computed by the WFM service every few minutes; this page only reads them.
 */
import { useMemo, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextField,
  useInShell,
} from '@d-contact/ui-react';
import { WfmApiError, type AdherenceDay, type WfmApi } from './api.js';
import { ListSkeleton, LoadAlert, useLoad } from './common.js';
import { addDays, adherenceByPerson } from './model.js';
import './wfm.css';

interface Props {
  api: WfmApi;
  onSignIn?: () => void;
}

const STATES = ['OFFLINE', 'AVAILABLE', 'RESERVED', 'BUSY', 'ACW', 'BREAK'] as const;
const ACTIVITIES = ['WORK', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'OFFLINE'] as const;

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function WfmAdherencePage({ api, onSignIn }: Props) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  // #1185 U5: inside a shell the page is part of its main landmark
  const Root = useInShell() ? 'div' : 'main';
  const today = todayLocal();
  const [range, setRange] = useState({ from: addDays(today, -6), to: today });
  const [draft, setDraft] = useState(range);
  const [days, reload] = useLoad(
    () => api.adherence(range.from, range.to),
    `adherence:${range.from}:${range.to}`,
  );
  const [opened, setOpened] = useState<AdherenceDay | null>(null);
  const items = days.data?.items ?? [];
  const people = useMemo(() => adherenceByPerson(items), [items]);

  const pct = (value: number | null) => (value === null ? '—' : t('adherence.pct', { value }));
  const day = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  const forbidden =
    days.status === 'failed' && days.error instanceof WfmApiError && days.error.status === 403;
  const rangeInvalid = draft.from > draft.to || addDays(draft.from, 30) < draft.to;

  return (
    <Root className="wfm-root">
      <header className="wfm-head">
        <h1 tabIndex={-1}>{t('adherence.title')}</h1>
        <p className="wfm-muted">{t('adherence.scope')}</p>
      </header>
      {forbidden ? (
        <LoadAlert error={days.error} onRetry={reload} onSignIn={onSignIn} />
      ) : (
        <>
          <form
            className="wfm-toolbar wfm-toolbar-start"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!rangeInvalid) setRange(draft);
            }}
          >
            <TextField
              label={t('adherence.from')}
              type="date"
              value={draft.from}
              onChange={(from) => setDraft({ ...draft, from })}
            />
            <TextField
              label={t('adherence.to')}
              type="date"
              value={draft.to}
              isInvalid={rangeInvalid}
              errorMessage={rangeInvalid ? t('adherence.rangeInvalid') : undefined}
              onChange={(to) => setDraft({ ...draft, to })}
            />
            <Button type="submit" isDisabled={rangeInvalid}>
              {t('adherence.show')}
            </Button>
          </form>
          {days.status === 'failed' ? (
            <LoadAlert error={days.error} onRetry={reload} onSignIn={onSignIn} />
          ) : null}
          {days.status === 'loading' && !days.data ? <ListSkeleton label={t('loading')} /> : null}
          {days.status === 'ready' && items.length === 0 ? (
            <p className="wfm-empty">{t('adherence.empty')}</p>
          ) : null}
          {people.length ? (
            <section className="wfm-section" aria-labelledby="wfm-adherence-people">
              <h2 id="wfm-adherence-people">{t('adherence.peopleTitle')}</h2>
              <div className="wfm-scroll" data-stale={days.status === 'loading' || undefined}>
                <Table aria-label={t('adherence.peopleTitle')}>
                  <TableHeader>
                    <Column isRowHeader>{t('adherence.person')}</Column>
                    <Column>{t('adherence.adherence')}</Column>
                    <Column>{t('adherence.conformance')}</Column>
                    <Column>{t('adherence.days')}</Column>
                  </TableHeader>
                  <TableBody>
                    {people.map((person) => (
                      <Row key={person.userId} id={person.userId}>
                        <Cell>
                          <span className="wfm-wrap">{person.userName}</span>
                        </Cell>
                        <Cell>
                          <span
                            className="wfm-num"
                            data-low={(person.adherencePct ?? 100) < 90 || undefined}
                          >
                            {pct(person.adherencePct)}
                            {(person.adherencePct ?? 100) < 90 ? (
                              <span className="wfm-low"> · {t('adherence.low')}</span>
                            ) : null}
                          </span>
                        </Cell>
                        <Cell>
                          <span className="wfm-num">{pct(person.conformancePct)}</span>
                        </Cell>
                        <Cell>{person.days}</Cell>
                      </Row>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </section>
          ) : null}
          {items.length ? (
            <section className="wfm-section" aria-labelledby="wfm-adherence-days">
              <h2 id="wfm-adherence-days">{t('adherence.daysTitle')}</h2>
              <div className="wfm-scroll" data-stale={days.status === 'loading' || undefined}>
                <Table aria-label={t('adherence.daysTitle')}>
                  <TableHeader>
                    <Column isRowHeader>{t('adherence.person')}</Column>
                    <Column>{t('adherence.date')}</Column>
                    <Column>{t('adherence.site')}</Column>
                    <Column>{t('adherence.adherence')}</Column>
                    <Column>{t('adherence.conformance')}</Column>
                    <Column>{t('adherence.exceptions')}</Column>
                  </TableHeader>
                  <TableBody>
                    {items.map((item) => (
                      <Row
                        key={`${item.userId}|${item.siteId}|${item.dateLocal}`}
                        id={`${item.userId}|${item.siteId}|${item.dateLocal}`}
                      >
                        <Cell>
                          <span className="wfm-wrap">{item.userName}</span>
                        </Cell>
                        <Cell>
                          <span className="wfm-nowrap">{day(item.dateLocal)}</span>
                        </Cell>
                        <Cell>
                          <span className="wfm-wrap">{item.siteName}</span>
                        </Cell>
                        <Cell>
                          <span
                            className="wfm-num"
                            data-low={(item.adherencePct ?? 100) < 90 || undefined}
                          >
                            {pct(item.adherencePct)}
                            {(item.adherencePct ?? 100) < 90 ? (
                              <span className="wfm-low"> · {t('adherence.low')}</span>
                            ) : null}
                          </span>
                        </Cell>
                        <Cell>
                          <span className="wfm-num">{pct(item.conformancePct)}</span>
                        </Cell>
                        <Cell>
                          {item.exceptions.length ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={t('adherence.openExceptions', {
                                name: item.userName,
                                date: day(item.dateLocal),
                              })}
                              onPress={() => setOpened(item)}
                            >
                              {t('adherence.exceptionCount', { count: item.exceptions.length })}
                            </Button>
                          ) : (
                            '—'
                          )}
                        </Cell>
                      </Row>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <p className="wfm-muted">{t('adherence.count', { count: items.length })}</p>
            </section>
          ) : null}
        </>
      )}
      {opened ? (
        <Dialog
          isOpen
          onOpenChange={(open) => (open ? undefined : setOpened(null))}
          title={t('adherence.exceptionsTitle', {
            name: opened.userName,
            date: day(opened.dateLocal),
          })}
        >
          <ul className="wfm-problems wfm-exceptions">
            {opened.exceptions.map((item) => (
              <li key={item.startUtc}>
                <strong>
                  {t('adherence.window', {
                    from: new Date(item.startUtc).toLocaleTimeString(locale, {
                      hour: '2-digit',
                      minute: '2-digit',
                    }),
                    to: new Date(item.endUtc).toLocaleTimeString(locale, {
                      hour: '2-digit',
                      minute: '2-digit',
                    }),
                  })}
                </strong>
                <span>
                  {t('adherence.expectedActual', {
                    expected: (ACTIVITIES as readonly string[]).includes(item.expectedActivity)
                      ? t(`activity.${item.expectedActivity as (typeof ACTIVITIES)[number]}`)
                      : item.expectedActivity,
                    actual:
                      item.actualState && (STATES as readonly string[]).includes(item.actualState)
                        ? t(`adherence.state.${item.actualState as (typeof STATES)[number]}`)
                        : t('adherence.state.NONE'),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </Dialog>
      ) : null}
    </Root>
  );
}
