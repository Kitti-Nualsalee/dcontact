/**
 * #1201 round 2b: the "Try the flow" panel. It replaces the step settings while open; the canvas
 * highlights the path the run took. Nothing here reaches the server except reading the schedules.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import {
  Button,
  ChatTranscript,
  Select,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
  type ChatTranscriptMessage,
} from '@d-contact/ui-react';
import type { BusinessHoursSchedule, FlowApi } from './api.js';
import { nodeName, portLabel, type FlowT } from './labels.js';
import { findNode } from './model.js';
import type { OptionsState } from './properties.js';
import {
  canAnswer,
  queueStatusQueues,
  simAbandon,
  simAnswer,
  simQueueAnswer,
  simStart,
  simTimeout,
  simVariables,
  type SimLine,
  type SimSession,
  type SimSettings,
} from './simulator.js';

type Schedules =
  { status: 'loading' } | { status: 'error' } | { status: 'ready'; list: BusinessHoursSchedule[] };

/** `YYYY-MM-DDTHH:mm` in the browser's time zone, for a datetime-local field */
function localInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function lineText(t: FlowT, line: SimLine, queueName: (id: string) => string): string {
  switch (line.kind) {
    case 'bot':
    case 'customer':
      return line.text;
    case 'enqueue':
      return t('sim.line.enqueue', { queue: queueName(line.queueId) });
    case 'queued':
      return t('sim.line.queued', { queue: queueName(line.queueId) });
    case 'queueFailed':
      return t('sim.line.queueFailed');
    case 'timeout':
      return t('sim.line.timeout');
    case 'closed':
      return t('sim.line.closed');
    case 'abandoned':
      return t('sim.line.abandoned');
    case 'failed':
      return t('sim.line.failed', { reason: t(`sim.reason.${line.reason}`, line.reason) });
  }
}

/** what the run depends on: the document without step positions, so arranging steps is not a change */
function logicKey(document: FlowDocumentV1): string {
  return JSON.stringify({ ...document, layout: undefined });
}

export function SimulatorPanel({
  api,
  document,
  options,
  errors,
  readOnly,
  session,
  startedWith,
  onSession,
  onClose,
  onGoTo,
  onShowProblems,
}: {
  api: FlowApi;
  document: FlowDocumentV1;
  options: OptionsState;
  /** errors of the current document; the run needs a flow that compiles */
  errors: number;
  /** a viewer cannot fix the flow, so the blocked message tells them who can */
  readOnly: boolean;
  session: SimSession | null;
  /** the document the running session started from, to tell the tester the flow changed since */
  startedWith: FlowDocumentV1 | null;
  onSession: (session: SimSession | null, document: FlowDocumentV1 | null) => void;
  onClose: () => void;
  onGoTo: (nodeId: string) => void;
  onShowProblems: () => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const ready = options.status === 'ready' ? options.options : null;
  const [schedules, setSchedules] = useState<Schedules>({ status: 'loading' });
  const loadSchedules = useCallback(() => {
    setSchedules({ status: 'loading' });
    api.businessHours().then(
      (result) => setSchedules({ status: 'ready', list: result.schedules }),
      () => setSchedules({ status: 'error' }),
    );
  }, [api]);
  useEffect(loadSchedules, [loadSchedules]);

  const [language, setLanguage] = useState<'th' | 'en'>(i18n.language === 'en' ? 'en' : 'th');
  const [channel, setChannel] = useState<'WEBCHAT' | 'LINE'>('WEBCHAT');
  const entries = (ready?.entries ?? []).filter((entry) =>
    channel === 'LINE' ? entry.kind === 'LINE_CHANNEL' : entry.kind !== 'LINE_CHANNEL',
  );
  const [entryId, setEntryId] = useState<string>('');
  const entry = entries.find((item) => item.id === entryId) ?? entries[0];
  const [customerName, setCustomerName] = useState(String(t('sim.defaultCustomer')));
  const [at, setAt] = useState(() => localInput(new Date()));
  const statusQueues = useMemo(() => queueStatusQueues(document), [document]);
  const [queueStatus, setQueueStatus] = useState<
    Record<string, { agents: string; waiting: string }>
  >({});
  const [firstMessage, setFirstMessage] = useState('');
  const [reply, setReply] = useState('');
  const [startProblem, setStartProblem] = useState<string | null>(null);
  const [tab, setTab] = useState<'chat' | 'path' | 'variables'>('chat');
  const root = useRef<HTMLElement>(null);
  // a button that answers removes itself, so focus moves to what the tester does next (never to <body>)
  const [focusTarget, setFocusTarget] = useState<'start' | 'next' | null>(null);
  // one region that stays in the panel announces what the flow said after Start and how the test ended;
  // a live region created together with its first content is often not read out
  const [announcement, setAnnouncement] = useState('');
  const announced = useRef(0);

  const queueName = (id: string) =>
    ready?.queues.find((queue) => queue.id.toLowerCase() === id.toLowerCase())?.name ??
    t('sim.unknownQueue');

  const nextFocus = (next: SimSession | null) => {
    setFocusTarget(next ? 'next' : 'start');
  };
  const update = (next: SimSession | null, from: FlowDocumentV1 | null = startedWith) => {
    onSession(next, from);
    nextFocus(next);
  };

  useEffect(() => {
    if (!session) {
      announced.current = 0;
      return;
    }
    const fresh = session.lines.slice(announced.current);
    announced.current = session.lines.length;
    // lines added after the first batch are read by the transcript's own log
    const first = fresh.length === session.lines.length;
    const parts = first
      ? fresh.filter((line) => line.kind === 'bot').map((line) => lineText(t, line, queueName))
      : [];
    if (session.run.outcome) parts.push(outcomeText(session));
    if (parts.length) setAnnouncement(parts.join('. '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  useEffect(() => {
    if (!focusTarget) return;
    setFocusTarget(null);
    const panel = root.current;
    if (!panel) return;
    const pick =
      focusTarget === 'start'
        ? panel.querySelector<HTMLElement>('[data-sim-focus="start"] button')
        : (panel.querySelector<HTMLElement>('[data-sim-focus="queue"] button') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="quick"] button') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="reply"] input') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="outcome"]'));
    pick?.focus();
  }, [focusTarget, session]);

  const outcomeText = (current: SimSession) => {
    const outcome = current.run.outcome!;
    const detail = [...current.lines]
      .reverse()
      .find((line) => ['queued', 'failed', 'abandoned', 'closed'].includes(line.kind));
    if (outcome.kind === 'QUEUED')
      return t('sim.outcome.QUEUED', { queue: queueName(outcome.queueId) });
    const head = t(`sim.outcome.${outcome.kind}`);
    return detail?.kind === 'failed' ? `${head} (${lineText(t, detail, queueName)})` : head;
  };

  const start = () => {
    if (schedules.status !== 'ready') return;
    const when = new Date(at);
    const settings: SimSettings = {
      language,
      channel,
      entryPointId: entry?.id ?? '',
      customerName,
      at: Number.isNaN(when.getTime()) ? new Date() : when,
      queueStatus: Object.fromEntries(
        statusQueues.map((id) => {
          const value = queueStatus[id] ?? { agents: '1', waiting: '0' };
          return [
            id,
            {
              availableAgents: Math.max(0, Number(value.agents) || 0),
              waiting: Math.max(0, Number(value.waiting) || 0),
              oldestWaitSec: 0,
            },
          ];
        }),
      ),
    };
    const result = simStart(document, settings, schedules.list, firstMessage);
    if (!result.ok) {
      setStartProblem(t(`sim.cannotStart.${result.reason}`));
      return;
    }
    setStartProblem(null);
    setFirstMessage('');
    setTab('chat');
    update(result.session, document);
  };

  const heading = (
    <div className="flow-sim-head">
      <h2 id="flow-sim-title">{t('sim.title')}</h2>
      <Button size="sm" variant="ghost" onPress={onClose}>
        {t('sim.close')}
      </Button>
    </div>
  );

  if (!session) {
    const blocked = errors > 0;
    return (
      <aside
        ref={root}
        className="flow-panel flow-panel-right flow-sim"
        aria-labelledby="flow-sim-title"
      >
        <div className="flows-visually-hidden" role="status" aria-live="polite">
          {announcement}
        </div>
        {heading}
        <p className="flows-muted">{t('sim.intro')}</p>
        {blocked ? (
          <div className="flows-banner flows-banner-critical" role="alert">
            <span>
              {readOnly
                ? t('sim.fixFirstViewer', { count: errors })
                : t('sim.fixFirst', { count: errors })}
            </span>
            {!readOnly ? (
              <Button size="sm" variant="secondary" onPress={onShowProblems}>
                {t('sim.showProblems')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {schedules.status === 'error' ? (
          <div className="flows-banner flows-banner-critical" role="alert">
            <span>{t('sim.schedulesFailed')}</span>
            <Button size="sm" variant="secondary" onPress={loadSchedules}>
              {t('sim.retry')}
            </Button>
          </div>
        ) : null}
        <fieldset className="flow-fieldset">
          <legend className="flows-visually-hidden">{t('sim.settings')}</legend>
          <div className="flows-grid-2">
            <Select
              label={t('sim.language')}
              selectedKey={language}
              onSelectionChange={(key) => setLanguage(key === 'en' ? 'en' : 'th')}
              options={[
                { id: 'th', label: t('sim.languageTh') },
                { id: 'en', label: t('sim.languageEn') },
              ]}
            />
            <Select
              label={t('sim.channel')}
              selectedKey={channel}
              onSelectionChange={(key) => {
                setChannel(key === 'LINE' ? 'LINE' : 'WEBCHAT');
                setEntryId('');
              }}
              options={[
                { id: 'WEBCHAT', label: t('entryKind.WEBCHAT_WIDGET') },
                { id: 'LINE', label: t('entryKind.LINE_CHANNEL') },
              ]}
            />
          </div>
          {entries.length > 0 ? (
            <Select
              label={t('sim.entry')}
              selectedKey={entry?.id ?? null}
              onSelectionChange={(key) => setEntryId(String(key))}
              options={entries.map((item) => ({ id: item.id, label: item.name }))}
            />
          ) : null}
          <TextField
            label={t('sim.customerName')}
            value={customerName}
            onChange={setCustomerName}
          />
          <TextField
            label={t('sim.at')}
            type="datetime-local"
            value={at}
            onChange={setAt}
            description={t('sim.atHelp')}
          />
          {statusQueues.map((id) => (
            <div key={id} className="flows-grid-2">
              <TextField
                label={t('sim.agents', { queue: queueName(id) })}
                inputMode="numeric"
                value={queueStatus[id]?.agents ?? '1'}
                onChange={(agents) =>
                  setQueueStatus({
                    ...queueStatus,
                    [id]: { ...(queueStatus[id] ?? { agents: '1', waiting: '0' }), agents },
                  })
                }
              />
              <TextField
                label={t('sim.waiting', { queue: queueName(id) })}
                inputMode="numeric"
                value={queueStatus[id]?.waiting ?? '0'}
                onChange={(waiting) =>
                  setQueueStatus({
                    ...queueStatus,
                    [id]: { ...(queueStatus[id] ?? { agents: '1', waiting: '0' }), waiting },
                  })
                }
              />
            </div>
          ))}
          <TextField
            label={t('sim.firstMessage')}
            value={firstMessage}
            onChange={setFirstMessage}
            description={t('sim.firstMessageHelp')}
          />
        </fieldset>
        {startProblem ? (
          <p className="flows-error" role="alert">
            {startProblem}
          </p>
        ) : null}
        <div data-sim-focus="start" className="flow-sim-buttons">
          <Button
            variant="primary"
            isDisabled={blocked || schedules.status !== 'ready'}
            onPress={start}
          >
            {t('sim.start')}
          </Button>
        </div>
      </aside>
    );
  }

  const ended = session.run.outcome !== null;
  const waitingInput = canAnswer(session);
  const lastBot = [...session.lines].reverse().find((line) => line.kind === 'bot');
  const quickReplies = waitingInput && lastBot?.kind === 'bot' ? lastBot.quickReplies : [];
  // the end of the test is said once, in the outcome line under the transcript
  const shown = session.lines.filter(
    (line) => !['queued', 'closed', 'abandoned', 'failed'].includes(line.kind),
  );
  const messages: ChatTranscriptMessage[] = shown.map((line) => ({
    id: line.id,
    side: line.kind === 'bot' ? 'other' : line.kind === 'customer' ? 'self' : 'system',
    ...(line.kind === 'bot'
      ? { author: t('sim.bot') }
      : line.kind === 'customer'
        ? { author: t('sim.customer') }
        : {}),
    text: lineText(t, line, queueName),
  }));
  const send = (text: string, optionId?: string) => {
    if (!text.trim()) return;
    update(simAnswer(session, text.trim(), optionId));
    setReply('');
  };
  const trace = session.run.trace.filter((entry) => entry.type !== 'EVENT');

  return (
    <aside
      ref={root}
      className="flow-panel flow-panel-right flow-sim"
      aria-labelledby="flow-sim-title"
    >
      <div className="flows-visually-hidden" role="status" aria-live="polite">
        {announcement}
      </div>
      {heading}
      {startedWith && logicKey(startedWith) !== logicKey(document) ? (
        <div className="flows-banner" role="status">
          <span>{t('sim.changed')}</span>
        </div>
      ) : null}
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) => setTab(key as typeof tab)}
        className="flow-panel-tabs"
      >
        <TabList aria-label={t('sim.title')}>
          <Tab id="chat">{t('sim.tab.chat')}</Tab>
          <Tab id="path">{t('sim.tab.path', { count: trace.length })}</Tab>
          <Tab id="variables">{t('sim.tab.variables')}</Tab>
        </TabList>
        <TabPanel id="chat" className="flow-panel-body flow-sim-chat">
          <ChatTranscript
            label={t('sim.transcript')}
            messages={messages}
            live
            newMessagesLabel={(count) => t('sim.newMessages', { count })}
            className="flow-sim-transcript"
          />
          {session.enqueue ? (
            <div
              className="flow-sim-ask"
              role="group"
              aria-labelledby="flow-sim-ask"
              data-sim-focus="queue"
            >
              <p id="flow-sim-ask">
                {t('sim.queueAsk', { queue: queueName(session.enqueue.queueId) })}
              </p>
              <div className="flow-sim-buttons">
                <Button size="sm" onPress={() => update(simQueueAnswer(session, 'primary'))}>
                  {t('sim.queueAccept')}
                </Button>
                {session.enqueue.fallbackQueueId ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onPress={() => update(simQueueAnswer(session, 'fallback'))}
                  >
                    {t('sim.queueFallback', { queue: queueName(session.enqueue.fallbackQueueId) })}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => update(simQueueAnswer(session, 'failed'))}
                >
                  {t('sim.queueRefuse')}
                </Button>
              </div>
            </div>
          ) : null}
          {waitingInput ? (
            <form
              className="flow-sim-reply"
              onSubmit={(event) => {
                event.preventDefault();
                send(reply);
              }}
            >
              {quickReplies.length > 0 ? (
                <div
                  className="flow-sim-buttons"
                  role="group"
                  aria-label={t('sim.quickReplies')}
                  data-sim-focus="quick"
                >
                  {quickReplies.map((option) => (
                    <Button
                      key={option.optionId}
                      size="sm"
                      variant="secondary"
                      onPress={() => send(option.label, option.optionId)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
              ) : null}
              <div data-sim-focus="reply">
                <TextField label={t('sim.reply')} value={reply} onChange={setReply} />
              </div>
              <div className="flow-sim-buttons">
                <Button size="sm" type="submit" isDisabled={!reply.trim()}>
                  {t('sim.send')}
                </Button>
                <Button size="sm" variant="ghost" onPress={() => update(simTimeout(session))}>
                  {t('sim.silent')}
                </Button>
              </div>
            </form>
          ) : null}
          {ended ? (
            <p className="flow-sim-outcome" tabIndex={-1} data-sim-focus="outcome">
              {outcomeText(session)}
            </p>
          ) : null}
        </TabPanel>
        <TabPanel id="path" className="flow-panel-body">
          <ol className="flow-sim-path">
            {trace.map((entry, index) => {
              const node = findNode(document, entry.nodeId);
              const name = node ? nodeName(t, node) : entry.nodeId;
              const port =
                node && entry.port ? portLabel(t, node, entry.port, i18n.language) : null;
              return (
                <li key={index}>
                  {node ? (
                    <button
                      type="button"
                      className="flow-sim-step"
                      onClick={() => onGoTo(entry.nodeId)}
                    >
                      <span>{name}</span>
                      {port ? <span className="flows-muted">→ {port}</span> : null}
                    </button>
                  ) : (
                    <span className="flow-sim-step">
                      <span>{name}</span>
                      <span className="flows-muted">{t('sim.removedStep')}</span>
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </TabPanel>
        <TabPanel id="variables" className="flow-panel-body">
          {simVariables(session).length === 0 ? (
            <p className="flows-muted">{t('sim.noVariables')}</p>
          ) : (
            <dl className="flows-facts">
              {simVariables(session).map((variable) => (
                <div key={variable.key} className="flow-sim-variable">
                  <dt>{variable.label ?? variable.key}</dt>
                  <dd>
                    {variable.sensitive
                      ? t('sim.masked')
                      : variable.value === ''
                        ? t('sim.empty')
                        : variable.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </TabPanel>
      </Tabs>
      <div className="flow-sim-buttons flow-sim-footer">
        <Button size="sm" variant="secondary" onPress={() => update(null, null)}>
          {t('sim.restart')}
        </Button>
        {!ended ? (
          <Button size="sm" variant="ghost" onPress={() => update(simAbandon(session))}>
            {t('sim.abandon')}
          </Button>
        ) : null}
      </div>
    </aside>
  );
}
