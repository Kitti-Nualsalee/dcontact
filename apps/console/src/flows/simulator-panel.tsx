/**
 * #1201 round 2b: the "Try the flow" panel. It replaces the step settings while open; the canvas
 * highlights the path the run took. Nothing here reaches the server except reading the schedules.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  DTMF_KEYS,
  PARTICIPANT_LIMITS,
  type DtmfKey,
  type FlowDocumentV1,
} from '@d-contact/flow-engine';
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
import { FlowApiError, type BusinessHoursSchedule, type FlowApi } from './api.js';
import { nodeName, portLabel, type FlowT } from './labels.js';
import { findNode } from './model.js';
import { dataTableOf } from '@d-contact/flow-engine';
import type { OptionsState } from './properties.js';
import { usePromptLibrary } from './prompt-library.js';
import {
  canAnswer,
  queueStatusQueues,
  simAbandon,
  simAnswer,
  simBotAnswer,
  simCallAnswer,
  simCallState,
  simHearPrompt,
  simKey,
  simQueueAnswer,
  simQueueWait,
  simQueueWaitEnd,
  simCallbackWait,
  simCallbackEnd,
  simVoicemailWait,
  simVoicemailEnd,
  simTransferWait,
  simTransferEnd,
  simLink,
  simStart,
  simSubflowId,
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

const SIM_PLAYER = 'simulator';

/** the keys in the order a phone shows them */
const KEYPAD = [...DTMF_KEYS.slice(1, 10), '*', '0', '#'] as DtmfKey[];

interface Names {
  queue(id: string): string;
  /** the files of a prompt, in order */
  clips(ids: readonly string[]): string;
  voice: boolean;
}

function lineText(t: FlowT, line: SimLine, names: Names): string {
  switch (line.kind) {
    case 'play':
      return t('sim.line.play', { files: names.clips(line.clips) });
    case 'key':
      return t('sim.line.key', { digit: line.key });
    case 'bot':
    case 'customer':
      return line.text;
    case 'enqueue': {
      const head = t(names.voice ? 'sim.voice.enqueue' : 'sim.line.enqueue', {
        queue: names.queue(line.queueId),
      });
      if (!line.waiting) return head;
      const { clips, timeoutClips, maxWaitSec } = line.waiting;
      return [
        head,
        clips.length
          ? t('sim.line.waiting', { files: names.clips(clips) })
          : t('sim.line.waitingRing'),
        // #1372 6b with the exit connected the limit leads to it and the closing audio is not played
        line.overflow
          ? t('sim.line.waitLimitOverflow', { count: maxWaitSec })
          : timeoutClips.length
            ? t('sim.line.waitLimitAudio', { count: maxWaitSec, files: names.clips(timeoutClips) })
            : t('sim.line.waitLimit', { count: maxWaitSec }),
      ].join(' · ');
    }
    case 'queued':
      return t(names.voice ? 'sim.voice.queued' : 'sim.line.queued', {
        queue: names.queue(line.queueId),
      });
    case 'queueFailed':
      return t('sim.line.queueFailed');
    case 'callback':
      return t(line.booked ? 'sim.voice.callbackBooked' : 'sim.voice.callbackFailed', {
        queue: names.queue(line.queueId),
      });
    case 'voicemail':
      return t(line.kept ? 'sim.voice.voicemailKept' : 'sim.voice.voicemailFailed', {
        queue: names.queue(line.queueId),
      });
    case 'transfer':
      return t(line.connected ? 'sim.voice.transferConnected' : 'sim.voice.transferFailed', {
        number: line.number,
      });
    case 'queueTaken':
      return t('sim.voice.queueTakenLine', { queue: names.queue(line.queueId) });
    case 'queueOverflow':
      return t('sim.voice.queueOverflow');
    case 'survey':
      return line.score === null
        ? t('sim.line.surveyNone')
        : t('sim.line.survey', { score: line.score });
    case 'timeout':
      return t(names.voice ? 'sim.voice.timeout' : 'sim.line.timeout');
    case 'closed':
      return t(names.voice ? 'sim.voice.closed' : 'sim.line.closed');
    case 'abandoned':
      return t(names.voice ? 'sim.voice.abandoned' : 'sim.line.abandoned');
    case 'failed':
      return t('sim.line.failed', { reason: t(`sim.reason.${line.reason}`, line.reason) });
    case 'botTurn':
      return line.name ? t('sim.line.botTurn', { name: line.name }) : t('sim.line.botTurnUnknown');
    case 'botUnavailable':
      return t('sim.line.botUnavailable');
    case 'botNoAnswer':
      return t('sim.line.botNoAnswer');
    case 'call':
      return line.fields.length
        ? t('sim.line.callWith', {
            request: `${line.method} ${line.path}`,
            fields: line.fields.join(', '),
          })
        : t('sim.line.call', { request: `${line.method} ${line.path}` });
    case 'callResult':
      return t(line.ok ? 'sim.line.callOk' : 'sim.line.callFailed');
    case 'callRefused':
      return t('sim.line.callRefused');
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
  const voice = document.family === 'VOICE';
  const library = usePromptLibrary();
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
  const entryKind = voice
    ? 'VOICE_DESTINATION'
    : channel === 'LINE'
      ? 'LINE_CHANNEL'
      : 'WEBCHAT_WIDGET';
  const entries = (ready?.entries ?? []).filter((entry) => entry.kind === entryKind);
  const [entryId, setEntryId] = useState<string>('');
  const entry = entries.find((item) => item.id === entryId) ?? entries[0];
  const [customerName, setCustomerName] = useState(String(t('sim.defaultCustomer')));
  const [callerNumber, setCallerNumber] = useState('0812345678');
  // #1372 only a flow that identifies the customer asks who the tester is
  const identifies = document.nodes.some((node) => node.type === 'IDENTIFY');
  const [knownCustomer, setKnownCustomer] = useState<'none' | 'known' | 'vip'>('none');
  const [at, setAt] = useState(() => localInput(new Date()));
  const statusQueues = useMemo(() => queueStatusQueues(document), [document]);
  const [queueStatus, setQueueStatus] = useState<
    Record<string, { agents: string; waiting: string }>
  >({});
  const [firstMessage, setFirstMessage] = useState('');
  const [reply, setReply] = useState('');
  const [startProblem, setStartProblem] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [tab, setTab] = useState<'chat' | 'path' | 'variables'>('chat');
  const root = useRef<HTMLElement>(null);
  useEffect(() => library.player.stop, [library.player.stop]);
  // a button that answers removes itself, so focus moves to what the tester does next (never to <body>)
  const [focusTarget, setFocusTarget] = useState<'start' | 'next' | null>(null);
  // one region that stays in the panel announces what the flow said after Start and how the test ended;
  // a live region created together with its first content is often not read out
  const [announcement, setAnnouncement] = useState('');
  const announced = useRef(0);

  const queueName = (id: string) =>
    ready?.queues.find((queue) => queue.id.toLowerCase() === id.toLowerCase())?.name ??
    t('sim.unknownQueue');
  const names: Names = {
    queue: queueName,
    clips: (ids) => ids.map(library.name).join(' + '),
    voice,
  };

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
      ? fresh
          .filter((line) => line.kind === 'bot' || line.kind === 'play')
          .map((line) => lineText(t, line, names))
      : [];
    if (session.run.outcome) parts.push(outcomeText(session));
    else if (simCallState(session)) parts.push(callText(session));
    // #1331 the tester's turn to answer for the bot or the outside system
    else if (session.botRequest)
      parts.push(
        session.compiled.family === 'VOICE'
          ? t('sim.botAsk.voiceStart')
          : session.botRequest.event === 'start' || session.botRequest.text === undefined
            ? t('sim.botAsk.start')
            : t('sim.botAsk.message', { text: session.botRequest.text }),
      );
    else if (session.call)
      parts.push(
        t('sim.callAsk.title', { request: `${session.call.method} ${session.call.path || '/'}` }),
      );
    if (parts.length) setAnnouncement(parts.join('\n'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  useEffect(() => {
    if (!focusTarget) return;
    setFocusTarget(null);
    const panel = root.current;
    if (!panel) return;
    // the next key of a number is pressed from where the last one was
    const keys = panel.querySelector('[data-sim-focus="keys"]');
    if (keys?.contains(window.document.activeElement)) return;
    const pick =
      focusTarget === 'start'
        ? panel.querySelector<HTMLElement>('[data-sim-focus="start"] button')
        : (panel.querySelector<HTMLElement>('[data-sim-focus="queue"] button') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="bot"] input') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="call"] textarea') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="keys"] button') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="quick"] button') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="reply"] input') ??
          panel.querySelector<HTMLElement>('[data-sim-focus="outcome"]'));
    pick?.focus();
  }, [focusTarget, session]);

  const outcomeText = (current: SimSession) => {
    const outcome = current.run.outcome!;
    const detail = [...current.lines]
      .reverse()
      .find((line) =>
        ['queued', 'failed', 'abandoned', 'closed', 'queueTaken'].includes(line.kind),
      );
    if (detail?.kind === 'queueTaken')
      return t('sim.voice.outcome.TAKEN', { queue: queueName(detail.queueId) });
    if (outcome.kind === 'QUEUED')
      return t(voice ? 'sim.voice.outcome.QUEUED' : 'sim.outcome.QUEUED', {
        queue: queueName(outcome.queueId),
      });
    // #1372 6d voice only
    if (outcome.kind === 'TRANSFERRED')
      return t('sim.voice.outcome.TRANSFERRED', { number: outcome.number });
    const head = t(voice ? `sim.voice.outcome.${outcome.kind}` : `sim.outcome.${outcome.kind}`);
    return detail?.kind === 'failed' ? `${head} (${lineText(t, detail, names)})` : head;
  };

  const callText = (current: SimSession) => {
    const wait = current.run.wait;
    const count = wait?.kind === 'INPUT' ? (wait.digits?.length ?? 0) : 0;
    if (count) return t('sim.voice.typed', { count });
    return t(simCallState(current) === 'PROMPT' ? 'sim.voice.prompt' : 'sim.voice.waiting');
  };

  const start = async () => {
    if (schedules.status !== 'ready') return;
    const when = new Date(at);
    const settings: SimSettings = {
      language,
      channel: voice ? 'VOICE' : channel,
      entryPointId: entry?.id ?? '',
      customerName,
      // without the lists the tester answers for every bot and call
      ...(ready
        ? {
            participants: Object.fromEntries(
              (ready.participants ?? []).map((participant) => [
                participant.id.toLowerCase(),
                {
                  name: participant.name,
                  kind: participant.kind,
                  enabled: participant.enabled,
                  usable: participant.usable ?? participant.enabled,
                  script: participant.script,
                },
              ]),
            ),
            connections: Object.fromEntries(
              (ready.connections ?? []).map((connection) => [
                connection.id.toLowerCase(),
                { enabled: connection.enabled },
              ]),
            ),
          }
        : {}),
      ...(voice
        ? {
            callerNumber,
            dialedNumber: entry?.name ?? '',
            promptDurationSec: Object.fromEntries(
              library.prompts.map((prompt) => [prompt.id.toLowerCase(), prompt.durationMs / 1000]),
            ),
          }
        : {}),
      at: Number.isNaN(when.getTime()) ? new Date() : when,
      customer:
        knownCustomer === 'none'
          ? null
          : {
              name: (voice ? String(t('sim.defaultCustomer')) : customerName).trim() || null,
              company: null,
              vip: knownCustomer === 'vip',
            },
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
    // #1372 6e the subflows called run at their published version, as for a new piece of work
    let unreachable = false;
    setLinking(true);
    const linked = await simLink(document, async (flowId) => {
      try {
        const detail = await api.detail(flowId);
        const published = detail.versions.find((version) => version.status === 'PUBLISHED');
        return published ? (await api.version(flowId, published.id)).document : null;
      } catch (error) {
        // a subflow that is gone is not published; anything else is a load that failed and can be tried again
        if (!(error instanceof FlowApiError && error.status === 404)) unreachable = true;
        return null;
      }
    }).finally(() => setLinking(false));
    if (unreachable) {
      setStartProblem(t('sim.subflowLoadFailed'));
      return;
    }
    // #1372 6f the tables the flow and its subflows look up, as saved now; one that is gone fails its step
    const tableIds = linked?.references.dataTableIds ?? [];
    if (tableIds.length) {
      setLinking(true);
      const tables = await Promise.all(
        tableIds.map((tableId) =>
          api.dataTables.detail(tableId).then(
            (table) => [tableId.toLowerCase(), dataTableOf(table)] as const,
            (error) => {
              if (!(error instanceof FlowApiError && error.status === 404)) unreachable = true;
              return null;
            },
          ),
        ),
      ).finally(() => setLinking(false));
      if (unreachable) {
        setStartProblem(t('sim.tablesLoadFailed'));
        return;
      }
      settings.dataTables = Object.fromEntries(
        tables.filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      );
    }
    const result = simStart(document, settings, schedules.list, voice ? '' : firstMessage, linked);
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
        <p className="flows-muted">{t(voice ? 'sim.voice.intro' : 'sim.intro')}</p>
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
              label={t(voice ? 'sim.voice.language' : 'sim.language')}
              selectedKey={language}
              onSelectionChange={(key) => setLanguage(key === 'en' ? 'en' : 'th')}
              options={[
                { id: 'th', label: t('sim.languageTh') },
                { id: 'en', label: t('sim.languageEn') },
              ]}
            />
            {voice ? (
              <TextField
                label={t('sim.voice.caller')}
                value={callerNumber}
                inputMode="tel"
                onChange={setCallerNumber}
              />
            ) : (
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
            )}
          </div>
          {entries.length > 0 ? (
            <Select
              label={t(voice ? 'sim.voice.number' : 'sim.entry')}
              selectedKey={entry?.id ?? null}
              onSelectionChange={(key) => setEntryId(String(key))}
              options={entries.map((item) => ({ id: item.id, label: item.name }))}
            />
          ) : null}
          {voice ? null : (
            <TextField
              label={t('sim.customerName')}
              value={customerName}
              onChange={setCustomerName}
            />
          )}
          {identifies ? (
            <Select
              label={t('sim.knownCustomer')}
              description={t('sim.knownCustomerHelp')}
              selectedKey={knownCustomer}
              onSelectionChange={(key) =>
                setKnownCustomer(key === 'known' || key === 'vip' ? key : 'none')
              }
              options={[
                { id: 'none', label: t('sim.customerUnknown') },
                { id: 'known', label: t('sim.customerKnown') },
                { id: 'vip', label: t('sim.customerVip') },
              ]}
            />
          ) : null}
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
          {voice ? null : (
            <TextField
              label={t('sim.firstMessage')}
              value={firstMessage}
              onChange={setFirstMessage}
              description={t('sim.firstMessageHelp')}
            />
          )}
        </fieldset>
        {startProblem ? (
          <p className="flows-error" role="alert">
            {startProblem}
          </p>
        ) : null}
        <div data-sim-focus="start" className="flow-sim-buttons">
          <Button
            variant="primary"
            isDisabled={blocked || linking || schedules.status !== 'ready'}
            onPress={start}
          >
            {t(linking ? 'sim.starting' : 'sim.start')}
          </Button>
        </div>
      </aside>
    );
  }

  const ended = session.run.outcome !== null;
  // #1372 6e the subflow the run is in, by the name the Admin gave it
  const inSubflow = simSubflowId(session);
  const subflowName = (flowId: string) =>
    ready?.subflows?.find((subflow) => subflow.id.toLowerCase() === flowId)?.name ??
    t('sim.subflowUnnamed');
  const waitingInput = canAnswer(session);
  const call = simCallState(session);
  const queueWait = simQueueWait(session);
  const callbackWait = simCallbackWait(session);
  const voicemailWait = simVoicemailWait(session);
  const transferWait = simTransferWait(session);
  const lastPlay = [...session.lines].reverse().find((line) => line.kind === 'play');
  const listening = library.player.active?.id === SIM_PLAYER;
  const press = (next: SimSession) => {
    library.player.stop();
    update(next);
  };
  const lastBot = [...session.lines].reverse().find((line) => line.kind === 'bot');
  const quickReplies = waitingInput && lastBot?.kind === 'bot' ? lastBot.quickReplies : [];
  // the end of the test is said once, in the outcome line under the transcript
  const shown = session.lines.filter(
    (line) => !['queued', 'closed', 'abandoned', 'failed'].includes(line.kind),
  );
  const messages: ChatTranscriptMessage[] = shown.map((line) => ({
    id: line.id,
    side:
      line.kind === 'bot' || line.kind === 'play'
        ? 'other'
        : line.kind === 'customer' || line.kind === 'key'
          ? 'self'
          : 'system',
    ...(line.kind === 'bot' && line.participant !== undefined
      ? { author: line.participant || t('sim.participant') }
      : line.kind === 'bot' || line.kind === 'play'
        ? { author: t('sim.bot') }
        : line.kind === 'customer' || line.kind === 'key'
          ? { author: t(voice ? 'sim.voice.customer' : 'sim.customer') }
          : {}),
    text: lineText(t, line, names),
  }));
  const send = (text: string, optionId?: string) => {
    if (!text.trim()) return;
    update(simAnswer(session, text.trim(), optionId));
    setReply('');
  };
  // a step that waited has one entry when it started and one when it was left; show it once
  const trace = session.run.trace
    .filter((entry) => entry.type !== 'EVENT')
    .filter((entry, index, all) => entry.port || all[index + 1]?.nodeId !== entry.nodeId);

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
          <Tab id="chat">{t(voice ? 'sim.voice.tab' : 'sim.tab.chat')}</Tab>
          <Tab id="path">{t('sim.tab.path', { count: trace.length })}</Tab>
          <Tab id="variables">{t('sim.tab.variables')}</Tab>
        </TabList>
        <TabPanel id="chat" className="flow-panel-body flow-sim-chat">
          {inSubflow ? (
            <p className="flows-muted flow-sim-subflow">
              {t('sim.inSubflow', { name: subflowName(inSubflow) })}
            </p>
          ) : null}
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
                {t(voice ? 'sim.voice.queueAsk' : 'sim.queueAsk', {
                  queue: queueName(session.enqueue.queueId),
                })}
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
          {queueWait ? (
            <div
              className="flow-sim-ask"
              role="group"
              aria-labelledby="flow-sim-wait"
              data-sim-focus="queue"
            >
              <p id="flow-sim-wait">
                {t('sim.voice.queueWaitAsk', { queue: queueName(queueWait.queueId) })}
              </p>
              <div className="flow-sim-buttons">
                <Button size="sm" onPress={() => update(simQueueWaitEnd(session, 'taken'))}>
                  {t('sim.voice.queueTaken')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => update(simQueueWaitEnd(session, 'overflow'))}
                >
                  {t('sim.voice.queueNobody')}
                </Button>
              </div>
            </div>
          ) : null}
          {callbackWait ? (
            <div
              className="flow-sim-ask"
              role="group"
              aria-labelledby="flow-sim-callback"
              data-sim-focus="queue"
            >
              <p id="flow-sim-callback">
                {t('sim.voice.callbackAsk', { queue: queueName(callbackWait.queueId) })}
              </p>
              <div className="flow-sim-buttons">
                <Button size="sm" onPress={() => update(simCallbackEnd(session, true))}>
                  {t('sim.voice.callbackBook')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => update(simCallbackEnd(session, false))}
                >
                  {t('sim.voice.callbackRefuse')}
                </Button>
              </div>
            </div>
          ) : null}
          {voicemailWait ? (
            <div
              className="flow-sim-ask"
              role="group"
              aria-labelledby="flow-sim-voicemail"
              data-sim-focus="queue"
            >
              <p id="flow-sim-voicemail">
                {t('sim.voice.voicemailAsk', {
                  queue: queueName(voicemailWait.queueId),
                  seconds: voicemailWait.maxSec,
                })}
              </p>
              <div className="flow-sim-buttons">
                <Button size="sm" onPress={() => update(simVoicemailEnd(session, true))}>
                  {t('sim.voice.voicemailKeep')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => update(simVoicemailEnd(session, false))}
                >
                  {t('sim.voice.voicemailLose')}
                </Button>
              </div>
            </div>
          ) : null}
          {transferWait ? (
            <div
              className="flow-sim-ask"
              role="group"
              aria-labelledby="flow-sim-transfer"
              data-sim-focus="queue"
            >
              <p id="flow-sim-transfer">
                {t('sim.voice.transferAsk', {
                  number: transferWait.number,
                  seconds: transferWait.ringSec,
                })}
              </p>
              <div className="flow-sim-buttons">
                <Button size="sm" onPress={() => update(simTransferEnd(session, true))}>
                  {t('sim.voice.transferAnswer')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => update(simTransferEnd(session, false))}
                >
                  {t('sim.voice.transferNoAnswer')}
                </Button>
              </div>
            </div>
          ) : null}
          {session.botRequest ? (
            <BotAsk
              key={session.botRequest.token ?? ''}
              session={session}
              onAnswer={(next) => update(next)}
            />
          ) : null}
          {session.call ? (
            <CallAsk key={session.call.token} session={session} onAnswer={(next) => update(next)} />
          ) : null}
          {call ? (
            <div className="flow-sim-reply" role="group" aria-label={t('sim.voice.keypad')}>
              <p>{callText(session)}</p>
              <div className="flow-sim-keypad" data-sim-focus="keys">
                {KEYPAD.map((key) => (
                  <Button
                    key={key}
                    size="sm"
                    variant="secondary"
                    aria-label={t('sim.voice.press', { digit: key })}
                    onPress={() => press(simKey(session, key))}
                  >
                    {key}
                  </Button>
                ))}
              </div>
              <div className="flow-sim-buttons">
                {lastPlay?.kind === 'play' ? (
                  <Button
                    size="sm"
                    onPress={() =>
                      listening
                        ? library.player.stop()
                        : library.player.play(SIM_PLAYER, lastPlay.clips)
                    }
                  >
                    {t(listening ? 'prompts.stop' : 'sim.voice.listen')}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onPress={() =>
                    press(call === 'PROMPT' ? simHearPrompt(session) : simTimeout(session))
                  }
                >
                  {t(call === 'PROMPT' ? 'sim.voice.heard' : 'sim.voice.silent')}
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
              // #1372 6e a step of a subflow is not on this canvas
              if (entry.flowId)
                // one line stands for the steps of a subflow in a row
                return trace[index - 1]?.flowId === entry.flowId ? null : (
                  <li key={index}>
                    <span className="flow-sim-step">
                      <span className="flows-muted">
                        {t('sim.subflowStep', { name: subflowName(entry.flowId) })}
                      </span>
                    </span>
                  </li>
                );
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
          {inSubflow ? (
            <p className="flows-muted">
              {t('sim.subflowVariables', { name: subflowName(inSubflow) })}
            </p>
          ) : null}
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
        <Button
          size="sm"
          variant="secondary"
          onPress={() => {
            library.player.stop();
            update(null, null);
          }}
        >
          {t('sim.restart')}
        </Button>
        {!ended ? (
          <Button size="sm" variant="ghost" onPress={() => press(simAbandon(session))}>
            {t(voice ? 'sim.voice.abandon' : 'sim.abandon')}
          </Button>
        ) : null}
      </div>
    </aside>
  );
}

/** #1331 the tester answers for an outside bot: what it says and how the turn ends */
function BotAsk({
  session,
  onAnswer,
}: {
  session: SimSession;
  onAnswer: (session: SimSession) => void;
}) {
  const { t } = useTranslation('flows');
  const [text, setText] = useState('');
  const [summary, setSummary] = useState('');
  const request = session.botRequest!;
  // #1365 a voice bot talks on the line and reports once, when it hangs up: no message, no further turn
  const voice = session.compiled.family === 'VOICE';
  const said = request.event === 'start' ? null : request.text;
  const answer = (status: 'continue' | 'resolved' | 'handoff' | 'failed') =>
    onAnswer(simBotAnswer(session, { status, text, ...(summary.trim() ? { summary } : {}) }));
  return (
    <div className="flow-sim-ask" role="group" aria-labelledby="flow-sim-bot" data-sim-focus="bot">
      <p id="flow-sim-bot">
        {voice
          ? t('sim.botAsk.voiceStart')
          : said === null || said === undefined
            ? t('sim.botAsk.start')
            : t('sim.botAsk.message', { text: said })}
      </p>
      {voice ? null : (
        <TextField
          label={t('sim.botAsk.text')}
          value={text}
          maxLength={PARTICIPANT_LIMITS.textLength}
          onChange={setText}
        />
      )}
      <TextField
        label={t('sim.botAsk.summary')}
        description={t('sim.botAsk.summaryHelp')}
        value={summary}
        maxLength={PARTICIPANT_LIMITS.handoffSummaryLength}
        onChange={setSummary}
      />
      <div className="flow-sim-buttons">
        {voice ? null : (
          <Button size="sm" isDisabled={!text.trim()} onPress={() => answer('continue')}>
            {t('sim.botAsk.continue')}
          </Button>
        )}
        <Button size="sm" variant="secondary" onPress={() => answer('resolved')}>
          {t('sim.botAsk.resolved')}
        </Button>
        <Button size="sm" variant="secondary" onPress={() => answer('handoff')}>
          {t('sim.botAsk.handoff')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onPress={() => onAnswer(simBotAnswer(session, { status: 'unavailable' }))}
        >
          {t(voice ? 'sim.botAsk.voiceUnavailable' : 'sim.botAsk.unavailable')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onPress={() => onAnswer(simBotAnswer(session, { status: 'noAnswer' }))}
        >
          {t('sim.botAsk.noAnswer')}
        </Button>
      </div>
    </div>
  );
}

/** #1331 the tester answers for the system an API step called, optionally with a JSON answer */
function CallAsk({
  session,
  onAnswer,
}: {
  session: SimSession;
  onAnswer: (session: SimSession) => void;
}) {
  const { t } = useTranslation('flows');
  const [body, setBody] = useState('{}');
  const [invalid, setInvalid] = useState(false);
  const request = session.call!;
  const succeed = () => {
    try {
      onAnswer(simCallAnswer(session, { ok: true, body: body.trim() ? JSON.parse(body) : null }));
    } catch {
      setInvalid(true);
    }
  };
  return (
    <div
      className="flow-sim-ask"
      role="group"
      aria-labelledby="flow-sim-call"
      data-sim-focus="call"
    >
      <p id="flow-sim-call">
        {t('sim.callAsk.title', { request: `${request.method} ${request.path || '/'}` })}
      </p>
      <TextField
        label={t('sim.callAsk.body')}
        description={t('sim.callAsk.bodyHelp')}
        value={body}
        multiline
        isInvalid={invalid}
        errorMessage={invalid ? t('sim.callAsk.bodyInvalid') : undefined}
        onChange={(value) => {
          setBody(value);
          setInvalid(false);
        }}
      />
      <div className="flow-sim-buttons">
        <Button size="sm" onPress={succeed}>
          {t('sim.callAsk.success')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onPress={() => onAnswer(simCallAnswer(session, { ok: false }))}
        >
          {t('sim.callAsk.failed')}
        </Button>
      </div>
    </div>
  );
}
