/**
 * #1112 Phone (ADR-040): an employee calls a number outside customer work. The dial pad and the current call on the
 * left, the user's own history on the right. The user's D-Phone rings first; once answered the number is called.
 * No customer, interaction or wrap-up is involved (ADR-040 section 1)
 *
 * Step 3: a call to the user's Phone number rings the D-Phone; while this area is open it shows the incoming call,
 * which the user answers on the D-Phone or declines here, and the history keeps incoming, declined and missed calls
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
  type PhoneDevice,
  type PhoneCallState,
} from './phone-api.js';
import { PhoneDevices } from './phone-devices.js';
import './phone.css';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '0'] as const;
const POLL_MS = 1_000;
/** how often the open area looks for an incoming call */
const INCOMING_POLL_MS = 2_000;
/** how often an answered call reads its D-Phone, so a mute made on the D-Phone shows here too */
const DEVICE_POLL_MS = 2_000;

const TONE: Record<PhoneCallState, BadgeTone> = {
  device_ringing: 'info',
  ringing: 'info',
  active: 'success',
  completed: 'neutral',
  not_answered: 'attention',
  busy: 'attention',
  cancelled: 'neutral',
  failed: 'critical',
  incoming: 'info',
  declined: 'neutral',
  missed: 'attention',
};

type Problem =
  | PhoneBlockReason
  | 'RATE_LIMITED'
  | 'DIAL_FAILED'
  | 'HANGUP_FAILED'
  | 'DECLINE_FAILED'
  | 'MUTE_FAILED';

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
  const numberLabel = (value: string | null) =>
    value ? displayNumber(value) : t('phone.history.withheld');
  const [number, setNumber] = useState('');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [dialing, setDialing] = useState(false);
  const [current, setCurrent] = useState<PhoneCall | null>(null);
  const [hangingUp, setHangingUp] = useState(false);
  /** the D-Phone of an answered call, for the mute button; null = not offered (the D-Phone still mutes) */
  const [device, setDevice] = useState<PhoneDevice | null>(null);
  const [muting, setMuting] = useState(false);
  const [history, setHistory] = useState<{
    status: 'loading' | 'ready' | 'error' | 'denied';
    calls: PhoneCall[];
    next: string | null;
    more: boolean;
  }>({ status: 'loading', calls: [], next: null, more: false });
  const [now, setNow] = useState(() => Date.now());
  const dialer = useRef<HTMLDivElement>(null);
  /** where focus goes after the left side changes: the number field, or the card's first action */
  const [focusTo, setFocusTo] = useState<'pad' | 'card' | 'title' | null>(null);
  /** an always-present live region, so an incoming call is announced wherever the user is */
  const [announcement, setAnnouncement] = useState('');
  const [moreFailed, setMoreFailed] = useState(false);
  /** the request id of the number on the pad, so a double click or a retry is the same call */
  const pending = useRef<{ number: string; id: string } | null>(null);

  const loadHistory = useCallback(async () => {
    try {
      const page = await api.history();
      setHistory({ status: 'ready', calls: page.calls, next: page.next, more: false });
    } catch (error) {
      setHistory((previous) => ({
        ...previous,
        status: error instanceof PhoneApiError && error.status === 403 ? 'denied' : 'error',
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
          if (!isLive(call)) {
            setFocusTo('card');
            void loadHistory();
          }
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [api, current?.callId, live, loadHistory]); // eslint-disable-line react-hooks/exhaustive-deps

  // an answered call: read its D-Phone, for the mute button and a mute made on the D-Phone itself
  const answered = current?.state === 'active' ? current.callId : null;
  useEffect(() => {
    if (!answered) {
      setDevice(null);
      return;
    }
    let stopped = false;
    const read = () =>
      void api
        .device(answered)
        .then((found) => {
          if (!stopped) setDevice(found);
        })
        .catch(() => undefined);
    read();
    const timer = window.setInterval(read, DEVICE_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [api, answered]);

  // an incoming call shows in place of the pad, or of a finished call's card
  useEffect(() => {
    if (!active || live) return;
    let stopped = false;
    const look = () =>
      void api
        .current()
        .then(({ call }) => {
          if (stopped || !call || !isLive(call)) return;
          setCurrent(call);
          setProblem(null);
          setNow(Date.now());
          // never onto Decline: a key the user meant for the pad must not refuse the call
          setFocusTo('title');
          setAnnouncement(
            call.number
              ? t('phone.announce.incoming', { number: displayNumber(call.number) })
              : t('phone.announce.incomingWithheld'),
          );
          void loadHistory();
        })
        .catch(() => undefined);
    // look at once: opening Phone from the incoming notice must show the call, not the pad
    look();
    const timer = window.setInterval(look, INCOMING_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [active, api, live, loadHistory, t]);

  // the pad or the card renders in place of the other: keep the keyboard on the left side, unless the user is elsewhere
  useEffect(() => {
    if (!focusTo) return;
    setFocusTo(null);
    const focused = document.activeElement;
    if (
      focusTo !== 'pad' &&
      focused &&
      focused !== document.body &&
      !dialer.current?.contains(focused) &&
      // the page's heading holds the focus right after the page opens (#1187)
      focused.id !== 'phone-title'
    )
      return;
    const target =
      focusTo === 'pad'
        ? dialer.current?.querySelector<HTMLElement>('input')
        : focusTo === 'title'
          ? dialer.current?.querySelector<HTMLElement>('#phone-current-title')
          : dialer.current?.querySelector<HTMLElement>('.phone-current button');
    target?.focus();
  }, [focusTo, current]);

  function backToPad(nextNumber?: string) {
    if (nextNumber !== undefined) setNumber(nextNumber);
    setCurrent(null);
    setProblem(null);
    setAnnouncement('');
    setFocusTo('pad');
  }

  function press(key: string) {
    const next = number + key;
    if (!acceptsNumberInput(next)) return;
    setNumber(next);
    setProblem(null);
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
      setFocusTo('card');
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
      const call = await api.hangup(current.callId);
      setCurrent(call);
      if (!isLive(call)) setFocusTo('card');
      void loadHistory();
    } catch {
      setProblem(current.state === 'incoming' ? 'DECLINE_FAILED' : 'HANGUP_FAILED');
    } finally {
      setHangingUp(false);
    }
  }

  async function toggleMute() {
    if (!current || !device || muting) return;
    const muted = !device.muted;
    setMuting(true);
    setProblem(null);
    try {
      const { outcome } = await api.mute(current.callId, muted);
      if (outcome !== 'APPLIED') throw new Error(outcome);
      setDevice({ ...device, muted });
      setAnnouncement(t(muted ? 'phone.announce.muted' : 'phone.announce.unmuted'));
    } catch {
      setProblem('MUTE_FAILED');
    } finally {
      setMuting(false);
    }
  }

  async function more() {
    if (!history.next) return;
    setHistory((previous) => ({ ...previous, more: true }));
    setMoreFailed(false);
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
      setMoreFailed(true);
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
      <div className="phone-head">
        <h1 id="phone-title">{t('phone.title')}</h1>
        <PhoneDevices
          api={api}
          active={active}
          live={live}
          onInterrupted={() => setFocusTo('title')}
        />
      </div>
      <p className="phone-visually-hidden" role="status" aria-live="assertive">
        {announcement}
      </p>
      <div className="phone-layout">
        <div className="phone-dialer" ref={dialer}>
          {current ? (
            <section className="phone-current" aria-labelledby="phone-current-title">
              <h2 id="phone-current-title" tabIndex={-1}>
                {current.direction === 'inbound'
                  ? t('phone.current.incomingTitle')
                  : t('phone.current.title')}
              </h2>
              <p className="phone-current-number">{numberLabel(current.number)}</p>
              <div className="phone-current-status" role="status" aria-live="polite">
                {current.state !== 'incoming' && (
                  <p className="phone-current-state">
                    <Badge tone={TONE[current.state]}>{t(`phone.state.${current.state}`)}</Badge>
                    {current.state === 'active' && device?.muted && (
                      <Badge tone="attention">{t('phone.muted')}</Badge>
                    )}
                  </p>
                )}
                <p className="phone-hint">
                  {t(
                    current.state === 'missed' && !current.number
                      ? 'phone.hint.missedWithheld'
                      : current.state === 'active' && device
                        ? 'phone.hint.activeMute'
                        : `phone.hint.${current.state}`,
                  )}
                </p>
              </div>
              {elapsed !== null && (
                <p className="phone-timer">
                  <span className="phone-visually-hidden">{t('phone.current.elapsed')} </span>
                  <time>{duration(elapsed)}</time>
                </p>
              )}
              {live ? (
                <div className="phone-actions">
                  {/* Hang up keeps its place: the mute button comes and goes with the D-Phone */}
                  <Button variant="danger" onPress={() => void hangup()} isDisabled={hangingUp}>
                    {current.state === 'incoming' ? t('phone.decline') : t('phone.hangup')}
                  </Button>
                  {current.state === 'active' && device && (
                    // not disabled while sending: a disabled button drops the keyboard focus mid-call
                    <Button onPress={() => void toggleMute()}>
                      {device.muted ? t('phone.unmute') : t('phone.mute')}
                    </Button>
                  )}
                </div>
              ) : (
                <div className="phone-actions">
                  {current.number && (
                    <Button
                      variant="primary"
                      onPress={() => backToPad(displayNumber(current.number!))}
                    >
                      {current.direction === 'inbound' ? t('phone.callBack') : t('phone.callAgain')}
                    </Button>
                  )}
                  <Button onPress={() => backToPad()}>{t('phone.close')}</Button>
                </div>
              )}
            </section>
          ) : (
            <form className="phone-pad" onSubmit={(event) => void dial(event)}>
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
          {current &&
            (problem === 'HANGUP_FAILED' ||
              problem === 'DECLINE_FAILED' ||
              problem === 'MUTE_FAILED') && (
              <p className="phone-problem" role="alert">
                {t(`phone.problem.${problem}`)}
              </p>
            )}
        </div>
        <section
          className="phone-history"
          aria-labelledby="phone-history-title"
          aria-busy={history.status === 'loading'}
        >
          <h2 id="phone-history-title">{t('phone.history.title')}</h2>
          <p className="phone-hint">
            {live ? t('phone.history.busyHint') : t('phone.history.retention')}
          </p>
          {history.status === 'error' && (
            <div className="phone-problem" role="alert">
              <p>{t('phone.history.failed')}</p>
              <Button size="sm" onPress={() => void loadHistory()}>
                {t('phone.history.retry')}
              </Button>
            </div>
          )}
          {history.status === 'error' && history.calls.length === 0 ? null : history.status ===
              'ready' && history.calls.length === 0 ? (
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
                      <Cell>
                        <span
                          className={call.number ? 'phone-number' : 'phone-number phone-withheld'}
                        >
                          {numberLabel(call.number)}
                        </span>{' '}
                        <span className="phone-direction">
                          {t(`phone.history.direction.${call.direction}`)}
                        </span>
                      </Cell>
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
                        {call.number && (
                          <Button
                            size="sm"
                            variant="ghost"
                            isDisabled={live}
                            aria-label={t(
                              call.direction === 'inbound'
                                ? 'phone.history.callBackLabel'
                                : 'phone.history.callAgainLabel',
                              { number: displayNumber(call.number) },
                            )}
                            onPress={() => {
                              backToPad(displayNumber(call.number!));
                            }}
                          >
                            {call.direction === 'inbound'
                              ? t('phone.history.callBack')
                              : t('phone.history.callAgain')}
                          </Button>
                        )}
                      </Cell>
                    </Row>
                  )
                }
              </TableBody>
            </Table>
          )}
          {moreFailed && (
            <p className="phone-problem" role="alert">
              {t('phone.history.moreFailed')}
            </p>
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
  direction: 'outbound',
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
