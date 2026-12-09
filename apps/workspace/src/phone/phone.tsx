/**
 * #1112 Phone (ADR-040): an employee calls a number outside customer work. The dial pad and the current call on the
 * left, the user's own history on the right. The user's D-Phone rings first; once answered the number is called.
 * No customer, interaction or wrap-up is involved (ADR-040 section 1)
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useFormatters, useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextField,
  type BadgeTone,
} from '@d-contact/ui-react';
import {
  acceptsNumberInput,
  displayNumber,
  isLive,
  PhoneApiError,
  phoneApi,
  type PhoneBlockReason,
  type PhoneCall,
  type PhoneCallState,
} from './phone-api.js';
import './phone.css';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '0'] as const;
const POLL_MS = 1_000;

const TONE: Record<PhoneCallState, BadgeTone> = {
  device_ringing: 'info',
  ringing: 'info',
  active: 'success',
  completed: 'neutral',
  not_answered: 'attention',
  busy: 'attention',
  cancelled: 'neutral',
  failed: 'critical',
};

type Problem = PhoneBlockReason | 'RATE_LIMITED' | 'FAILED' | 'DIAL_FAILED' | 'HANGUP_FAILED';

export interface PhoneProps {
  baseUrl: string;
  accessToken: () => string | undefined;
  /** the area is on screen; history refreshes when the user comes back */
  active: boolean;
}

function requestId() {
  return `ws-${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 40);
}

export function Phone({ baseUrl, accessToken, active }: PhoneProps) {
  const { t } = useTranslation('workspace');
  const format = useFormatters();
  const api = useRef(phoneApi(baseUrl, accessToken)).current;
  const [number, setNumber] = useState('');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [dialing, setDialing] = useState(false);
  const [current, setCurrent] = useState<PhoneCall | null>(null);
  const [hangingUp, setHangingUp] = useState(false);
  const [history, setHistory] = useState<{
    status: 'loading' | 'ready' | 'error' | 'denied';
    calls: PhoneCall[];
    next: string | null;
    more: boolean;
  }>({ status: 'loading', calls: [], next: null, more: false });
  const [now, setNow] = useState(() => Date.now());
  const pad = useRef<HTMLFormElement>(null);
  const [focusPad, setFocusPad] = useState(false);
  /** the request id of the number on the pad, so a double click or a retry is the same call */
  const pending = useRef<{ number: string; id: string } | null>(null);

  const loadHistory = useCallback(async () => {
    try {
      const page = await api.history();
      setHistory({ status: 'ready', calls: page.calls, next: page.next, more: false });
    } catch (error) {
      setHistory((previous) => ({
        ...previous,
        status:
          error instanceof PhoneApiError && (error.status === 401 || error.status === 403)
            ? 'denied'
            : 'error',
      }));
    }
  }, [api]);

  useEffect(() => {
    if (active) void loadHistory();
  }, [active, loadHistory]);

  // follow the current call until it ends
  const live = current ? isLive(current) : false;
  useEffect(() => {
    if (!current || !live) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      void api
        .call(current.callId)
        .then((call) => {
          if (stopped) return;
          setCurrent(call);
          if (!isLive(call)) void loadHistory();
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [api, current?.callId, live, loadHistory]); // eslint-disable-line react-hooks/exhaustive-deps

  // the pad may only render after the current call card closes
  useEffect(() => {
    if (!focusPad) return;
    pad.current?.querySelector('input')?.focus();
    setFocusPad(false);
  }, [focusPad, current]);

  function press(key: string) {
    const next = number + key;
    if (!acceptsNumberInput(next)) return;
    setNumber(next);
    setProblem(null);
    setFocusPad(true);
  }

  async function dial(event?: FormEvent) {
    event?.preventDefault();
    const value = number.trim();
    if (!value || dialing || live) return;
    if (pending.current?.number !== value) pending.current = { number: value, id: requestId() };
    setDialing(true);
    setProblem(null);
    try {
      const result = await api.dial(value, pending.current.id);
      if (result.status === 'blocked') {
        pending.current = null;
        setProblem(result.reason);
        return;
      }
      pending.current = null;
      setCurrent(await api.call(result.callId));
      setNow(Date.now());
      void loadHistory();
    } catch (error) {
      setProblem(
        error instanceof PhoneApiError && error.status === 429 ? 'RATE_LIMITED' : 'DIAL_FAILED',
      );
    } finally {
      setDialing(false);
    }
  }

  async function hangup() {
    if (!current) return;
    setHangingUp(true);
    try {
      setCurrent(await api.hangup(current.callId));
    } catch {
      setProblem('HANGUP_FAILED');
    } finally {
      setHangingUp(false);
    }
  }

  async function more() {
    if (!history.next) return;
    setHistory((previous) => ({ ...previous, more: true }));
    try {
      const page = await api.history(history.next);
      setHistory((previous) => ({
        status: 'ready',
        calls: [...previous.calls, ...page.calls],
        next: page.next,
        more: false,
      }));
    } catch {
      setHistory((previous) => ({ ...previous, more: false }));
      setProblem('FAILED');
    }
  }

  const elapsed =
    current?.state === 'active' && current.answeredAt
      ? Math.max(0, Math.floor((now - new Date(current.answeredAt).getTime()) / 1000))
      : null;

  if (history.status === 'denied')
    return (
      <section className="phone" aria-labelledby="phone-title">
        <h1 id="phone-title">{t('phone.title')}</h1>
        <div className="phone-notice" role="status">
          <h2>{t('phone.denied.title')}</h2>
          <p>{t('phone.denied.body')}</p>
        </div>
      </section>
    );

  return (
    <section className="phone" aria-labelledby="phone-title">
      <h1 id="phone-title">{t('phone.title')}</h1>
      <div className="phone-layout">
        <div className="phone-dialer">
          {current ? (
            <section className="phone-current" aria-labelledby="phone-current-title">
              <h2 id="phone-current-title">{t('phone.current.title')}</h2>
              <p className="phone-current-number">{displayNumber(current.number)}</p>
              <p className="phone-current-state" role="status" aria-live="polite">
                <Badge tone={TONE[current.state]}>{t(`phone.state.${current.state}`)}</Badge>
                {elapsed !== null && <span className="phone-timer">{duration(elapsed)}</span>}
              </p>
              <p className="phone-hint">{t(`phone.hint.${current.state}`)}</p>
              {live ? (
                <Button variant="danger" onPress={() => void hangup()} isDisabled={hangingUp}>
                  {t('phone.hangup')}
                </Button>
              ) : (
                <div className="phone-actions">
                  <Button
                    variant="primary"
                    onPress={() => {
                      setNumber(displayNumber(current.number));
                      setCurrent(null);
                    }}
                  >
                    {t('phone.callAgain')}
                  </Button>
                  <Button onPress={() => setCurrent(null)}>{t('phone.close')}</Button>
                </div>
              )}
            </section>
          ) : (
            <form className="phone-pad" ref={pad} onSubmit={(event) => void dial(event)}>
              <h2>{t('phone.dial.title')}</h2>
              <TextField
                label={t('phone.dial.number')}
                description={t('phone.dial.numberHelp')}
                value={number}
                onChange={(value) => {
                  if (!acceptsNumberInput(value)) return;
                  setNumber(value);
                  setProblem(null);
                }}
                inputMode="tel"
                autoComplete="off"
                name="phone-number"
                isInvalid={problem === 'INVALID_NUMBER'}
                errorMessage={
                  problem === 'INVALID_NUMBER' ? t('phone.problem.INVALID_NUMBER') : undefined
                }
              />
              <div className="phone-keys" role="group" aria-label={t('phone.dial.keypad')}>
                {KEYS.map((key) => (
                  <Button key={key} className="phone-key" onPress={() => press(key)}>
                    {key}
                  </Button>
                ))}
                <Button
                  className="phone-key"
                  aria-label={t('phone.dial.delete')}
                  onPress={() => {
                    setNumber((value) => value.slice(0, -1));
                    setFocusPad(true);
                  }}
                  isDisabled={!number}
                >
                  ⌫
                </Button>
              </div>
              {problem && problem !== 'INVALID_NUMBER' && (
                <p className="phone-problem" role="alert">
                  {t(`phone.problem.${problem}`)}
                </p>
              )}
              <Button type="submit" variant="primary" isDisabled={!number.trim() || dialing}>
                {dialing ? t('phone.dial.calling') : t('phone.dial.call')}
              </Button>
            </form>
          )}
          {current && problem === 'HANGUP_FAILED' && (
            <p className="phone-problem" role="alert">
              {t('phone.problem.HANGUP_FAILED')}
            </p>
          )}
        </div>
        <section className="phone-history" aria-labelledby="phone-history-title">
          <h2 id="phone-history-title">{t('phone.history.title')}</h2>
          <p className="phone-hint">{t('phone.history.retention')}</p>
          {history.status === 'error' && (
            <div className="phone-problem" role="alert">
              <p>{t('phone.history.failed')}</p>
              <Button size="sm" onPress={() => void loadHistory()}>
                {t('phone.history.retry')}
              </Button>
            </div>
          )}
          {history.status === 'ready' && history.calls.length === 0 ? (
            <p className="phone-empty">{t('phone.history.empty')}</p>
          ) : (
            <Table aria-labelledby="phone-history-title" className="phone-table">
              <TableHeader>
                <Column isRowHeader>{t('phone.history.number')}</Column>
                <Column>{t('phone.history.result')}</Column>
                <Column>{t('phone.history.time')}</Column>
                <Column>{t('phone.history.duration')}</Column>
                <Column>
                  <span className="phone-visually-hidden">{t('phone.history.actions')}</span>
                </Column>
              </TableHeader>
              <TableBody
                items={
                  history.status === 'loading'
                    ? SKELETON
                    : history.calls.map((call) =>
                        call.callId === current?.callId ? current : call,
                      )
                }
                dependencies={[history.status, live, current, t]}
              >
                {(call) =>
                  call.callId.startsWith('skeleton') ? (
                    <Row id={call.callId}>
                      {[0, 1, 2, 3, 4].map((column) => (
                        <Cell key={column}>
                          <span className="phone-skeleton" aria-hidden="true" />
                        </Cell>
                      ))}
                    </Row>
                  ) : (
                    <Row id={call.callId}>
                      <Cell>{displayNumber(call.number)}</Cell>
                      <Cell>
                        <Badge tone={TONE[call.state]}>{t(`phone.state.${call.state}`)}</Badge>
                      </Cell>
                      <Cell>
                        <time dateTime={call.startedAt}>{format.dateTime(call.startedAt)}</time>
                      </Cell>
                      <Cell>
                        {call.durationSeconds === null ? '–' : duration(call.durationSeconds)}
                      </Cell>
                      <Cell>
                        <Button
                          size="sm"
                          variant="ghost"
                          isDisabled={live}
                          aria-label={t('phone.history.callAgainLabel', {
                            number: displayNumber(call.number),
                          })}
                          onPress={() => {
                            setCurrent(null);
                            setNumber(displayNumber(call.number));
                            setProblem(null);
                            setFocusPad(true);
                          }}
                        >
                          {t('phone.history.callAgain')}
                        </Button>
                      </Cell>
                    </Row>
                  )
                }
              </TableBody>
            </Table>
          )}
          {history.next && (
            <Button onPress={() => void more()} isDisabled={history.more}>
              {t('phone.history.more')}
            </Button>
          )}
        </section>
      </div>
    </section>
  );
}

const SKELETON: PhoneCall[] = [0, 1, 2, 3].map((index) => ({
  callId: `skeleton-${index}`,
  number: '',
  state: 'completed',
  startedAt: '',
  answeredAt: null,
  endedAt: null,
  durationSeconds: null,
}));

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}
