import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, SearchField, Tab, TabList, TabPanel, Tabs, TextField } from '@d-contact/ui-react';
import { AgentApiError } from './agent-api-error.js';
import './call-transfer.css';

/** #1267 a queue the call can be sent to; only FREE and BUSY take it */
export interface TransferTarget {
  id: string;
  name: string;
  state: 'FREE' | 'BUSY' | 'CLOSED' | 'UNSTAFFED' | 'OFF';
}

/** a colleague to talk to first; only FREE can be called */
export interface ConsultTarget {
  id: string;
  name: string;
  teamName: string | null;
  state: 'FREE' | 'BUSY' | 'AWAY' | 'OFFLINE';
}

type Target = TransferTarget | ConsultTarget;
export type TransferKind = 'QUEUE' | 'CONSULT';
export type ConsultAction = 'complete' | 'return' | 'leave';

/** the Agent's latest request on the call in hand, as the server has it */
export interface CallTransfer {
  id: string;
  /** absent: a server that only transfers to queues */
  kind?: TransferKind;
  status: string;
  reason: string | null;
  queueName: string | null;
  agentName?: string | null;
  /** since when the customer waits while the two Agents talk */
  customerHeldAt?: string | null;
}

/** a colleague calls this Agent before sending a customer on; the note comes once they have answered */
export interface ConsultCall {
  id: string;
  status: string;
  agentName: string | null;
  queueName: string | null;
  note: string | null;
}

/** who sent the call here; the note comes once the Agent has answered */
export interface TransferredFrom {
  agentName: string | null;
  queueName: string | null;
  note: string | null;
}

export interface TransferRequest {
  transferId: string;
  targetQueueId?: string;
  targetAgentId?: string;
  note?: string;
}

export interface CallTransferApi {
  targets(interactionId: string): Promise<TransferTarget[]>;
  colleagues(interactionId: string, search: string): Promise<ConsultTarget[]>;
  request(
    interactionId: string,
    request: TransferRequest,
  ): Promise<{ status: string; reason?: string }>;
  act(transferId: string, action: ConsultAction): Promise<{ status: string }>;
}

export interface TransferableCall {
  id: string;
  state: string;
  /** absent: this call is outside what can be transferred at all, so there is no button */
  transferable?: boolean;
  /** the ways the queue of the call leaves open; absent from an API before T6, where both are */
  transferKinds?: TransferKind[];
  transfer?: CallTransfer;
  transferredFrom?: TransferredFrom;
  recording?: { paused: boolean };
}

const KINDS: readonly TransferKind[] = ['QUEUE', 'CONSULT'];
const NOTE_MAX = 1000;
const TARGETS_REREAD_MS = 10_000;
const MOVING_REREAD_MS = 1_000;

const OPEN = ['REQUESTED', 'RINGING', 'TALKING', 'COMPLETING', 'RETURNING'];
const SEARCH_DELAY_MS = 250;
/** the most colleagues the server lists at once */
const COLLEAGUES_MAX = 50;
/** a press this soon after the step changed was meant for what was there before */
const SETTLE_MS = 400;
/** the server takes the customer back after five minutes; say so a minute before */
const HOLD_WARNING_MS = 240_000;

const takesCalls = (kind: TransferKind, target: Target) =>
  target.state === 'FREE' || (kind === 'QUEUE' && target.state === 'BUSY');

type SendError = 'notReady' | 'notActive' | 'unknown';

/** Asks for the next step of a consult; the button stays pending until the snapshot shows another step. */
function useConsultAction(
  consult: { id: string; status: string } | undefined | null,
  api: CallTransferApi | undefined,
  reread: () => void,
) {
  const [asked, setAsked] = useState<{
    id: string;
    status: string;
    action: ConsultAction;
    failed?: boolean;
  }>();
  const own = asked && asked.id === consult?.id && asked.status === consult.status ? asked : null;
  return {
    pending: own && !own.failed ? own.action : undefined,
    failed: !!own?.failed,
    async act(action: ConsultAction) {
      if (!api || !consult || (own && !own.failed)) return;
      const { id, status } = consult;
      setAsked({ id, status, action });
      try {
        const answer = await api.act(id, action);
        // past that step already, or too early for it
        if (answer.status === status) setAsked(undefined);
      } catch {
        setAsked({ id, status, action, failed: true });
      }
      reread();
    },
  };
}

/**
 * Sends the call in hand to another queue, or asks a colleague first while the customer waits. What happened is what the snapshot says; this only holds what the Agent
 * typed and what was asked last, by the page, so that moving to a chat and back does not lose it.
 */
export function useCallTransfer({
  call,
  api,
  reread,
}: {
  call: TransferableCall | undefined;
  /** absent: the deployment has transfer off */
  api: CallTransferApi | undefined;
  reread(): void;
}) {
  const id = call?.state === 'ACTIVE' ? call.id : undefined;
  const [local, setLocal] = useState<{
    id: string;
    open?: boolean;
    kind?: TransferKind;
    targetIds?: Partial<Record<TransferKind, string>>;
    note?: string;
    sending?: boolean;
    error?: SendError;
    /** kept until the server answers, so that asking again is the same request */
    pending?: { transferId: string; kind: TransferKind; targetId: string };
    /** taken by the server; the customer is on the way even before a snapshot says so */
    accepted?: { transferId: string; kind: TransferKind; name: string };
    /** the request that came to nothing and the Agent has read about */
    seen?: string;
  }>();
  const own = local && local.id === id ? local : undefined;
  const change = (values: Partial<NonNullable<typeof local>>) => {
    if (!id) return;
    setLocal((last) => ({ ...(last?.id === id ? last : {}), ...values, id }));
  };
  const transfer = call?.transfer;
  const awaited = !!own?.accepted && own.accepted.transferId !== transfer?.id;
  const known: CallTransfer | undefined =
    awaited && own.accepted
      ? {
          id: own.accepted.transferId,
          kind: own.accepted.kind,
          status: 'REQUESTED',
          reason: null,
          queueName: own.accepted.name,
          agentName: own.accepted.name,
        }
      : transfer;
  const moving = !!id && !!known && OPEN.includes(known.status);
  const consulting = moving && known.kind === 'CONSULT' ? known : undefined;
  // the answer was lost, but the snapshot has the request: the panel has nothing left to ask
  const landed = !!own?.pending && !own.sending && own.pending.transferId === transfer?.id;
  useEffect(() => {
    if (landed)
      setLocal((last) => last && { ...last, open: false, error: undefined, pending: undefined });
  }, [landed]);

  const reading = useRef(reread);
  reading.current = reread;
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => reading.current(), MOVING_REREAD_MS);
    return () => clearInterval(timer);
  }, [moving]);

  const consultAction = useConsultAction(consulting, api, () => reading.current());
  const kinds = KINDS.filter((kind) => call?.transferKinds?.includes(kind) ?? true);

  return {
    available: !!api && !!id && call?.transferable !== undefined,
    supported: call?.transferable === true && kinds.length > 0,
    /** this kind of call could be transferred, but the Admin closed both ways for its queue */
    closed: call?.transferable === true && !kinds.length,
    kinds,
    moving,
    movingTo: known?.queueName,
    /** the consult the customer waits for, and what the Agent can do about it */
    consult: consulting && { ...consulting, ...consultAction },
    open: !!own?.open && !moving && !landed,
    kind: own?.kind && kinds.includes(own.kind) ? own.kind : (kinds[0] ?? 'QUEUE'),
    targetIds: own?.targetIds ?? {},
    note: own?.note ?? '',
    sending: !!own?.sending,
    error: own?.error,
    failed:
      !!id &&
      !moving &&
      (transfer?.status === 'FAILED' || transfer?.status === 'RETURNED') &&
      own?.seen !== transfer.id,
    transfer,
    show(open: boolean) {
      // the answer is shown in the panel
      if (own?.sending) return;
      change({ open, error: undefined, ...(transfer ? { seen: transfer.id } : {}) });
    },
    dismiss: () => change({ seen: transfer?.id }),
    look: (kind: TransferKind) => change({ kind, error: undefined }),
    choose: (kind: TransferKind, targetId: string) =>
      change({ targetIds: { ...own?.targetIds, [kind]: targetId }, error: undefined }),
    write: (note: string) => change({ note }),
    async send(kind: TransferKind, { id: targetId, name }: Target) {
      if (!api || !id || own?.sending) return;
      const note = (own?.note ?? '').trim();
      const pending =
        own?.pending?.kind === kind && own.pending.targetId === targetId
          ? own.pending
          : { transferId: crypto.randomUUID(), kind, targetId };
      change({ sending: true, error: undefined, pending });
      const settle = (values: Partial<NonNullable<typeof local>>) =>
        setLocal((last) => (last?.id === id ? { ...last, sending: false, ...values } : last));
      try {
        const answer = await api.request(id, {
          transferId: pending.transferId,
          ...(kind === 'QUEUE' ? { targetQueueId: targetId } : { targetAgentId: targetId }),
          ...(note ? { note } : {}),
        });
        // the panel stays open with the note, so another choice is at hand
        if (answer.status === 'FAILED')
          settle({ error: 'notReady', pending: undefined, seen: pending.transferId });
        else
          settle({
            open: false,
            pending: undefined,
            accepted: { transferId: pending.transferId, kind, name },
          });
      } catch (error) {
        // a refusal stored nothing; anything else may have reached the server
        if (error instanceof AgentApiError && error.status >= 400 && error.status < 500)
          settle({
            error: error.code === 'TRANSFER_TARGET_UNKNOWN' ? 'notReady' : 'notActive',
            pending: undefined,
          });
        else settle({ error: 'unknown' });
      }
      reading.current();
    },
    targets:
      api && id
        ? (kind: TransferKind, search: string): Promise<Target[]> =>
            kind === 'QUEUE' ? api.targets(id) : api.colleagues(id, search)
        : undefined,
    recordingPaused: !!call?.recording?.paused,
  };
}

export type CallTransferState = ReturnType<typeof useCallTransfer>;

const PANEL_ID = 'aw-transfer-panel';

/** the focus is lost only when what had it went away; never take it from what the Agent works with */
const focusIsLost = () => !document.activeElement || document.activeElement === document.body;
const focusTransferButton = () =>
  document.querySelector<HTMLElement>('.aw-transfer-action button')?.focus();

/** in the bar of the call; the panel gives the focus back to it */
export function TransferButton({ state }: { state: CallTransferState }) {
  const { t } = useTranslation('workspace');
  const action = useRef<HTMLSpanElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !state.open) action.current?.querySelector('button')?.focus();
    wasOpen.current = state.open;
  }, [state.open]);
  if (!state.available || state.moving) return null;
  return (
    <span ref={action} className="aw-transfer-action">
      {state.supported ? null : (
        <span className="aw-call-meta">
          {t(state.closed ? 'transfer.closedByQueue' : 'transfer.notSupported')}
        </span>
      )}
      <Button
        size="sm"
        variant="secondary"
        isDisabled={!state.supported}
        aria-expanded={state.open}
        aria-controls={state.open ? PANEL_ID : undefined}
        onPress={() => state.show(!state.open)}
      >
        {t('transfer.action')}
      </Button>
    </span>
  );
}

const ENDED: Record<string, 'done' | 'customerLeft' | 'agentLeft' | undefined> = {
  COMPLETED: 'done',
  CUSTOMER_LEFT: 'customerLeft',
  AGENT_LEFT: 'agentLeft',
};
const CONSULT_STEP = {
  REQUESTED: 'holding',
  RINGING: 'ringing',
  TALKING: 'talking',
  COMPLETING: 'completing',
  RETURNING: 'returning',
} as const;
const CONSULT_BACK: Record<
  string,
  'noAnswer' | 'cancelled' | 'left' | 'holdLimit' | 'notJoined' | 'notReady' | undefined
> = {
  NO_ANSWER: 'noAnswer',
  AGENT_CANCELLED: 'cancelled',
  CONSULT_HANGUP: 'left',
  HOLD_LIMIT: 'holdLimit',
  BRIDGE_FAILED: 'notJoined',
  TARGET_NOT_READY: 'notReady',
};

const heldFor = (since: string | null | undefined, now: number) =>
  since ? Math.max(0, now - Date.parse(since)) : undefined;
const clock = (milliseconds: number) => {
  const seconds = Math.floor(milliseconds / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** what became of the Agent's request, and who sent the call here */
export function TransferNotice({
  state,
  call,
  now,
}: {
  state: CallTransferState;
  call: TransferableCall | undefined;
  now: number;
}) {
  const { t } = useTranslation('workspace');
  const notice = useRef<HTMLElement>(null);
  const status = call?.state === 'WRAPUP' ? call.transfer?.status : undefined;
  const ended = ENDED[status ?? ''];
  const { consult } = state;
  const step = consult
    ? `consult ${consult.status}`
    : state.moving
      ? 'moving'
      : state.failed
        ? 'failed'
        : ended
          ? 'ended'
          : 'none';
  const lastStep = useRef(step);
  useEffect(() => {
    const before = lastStep.current;
    lastStep.current = step;
    if (before === step || !focusIsLost()) return;
    if (step !== 'failed' && step !== 'none') notice.current?.focus({ preventScroll: true });
    else if (call?.state === 'ACTIVE') focusTransferButton();
  }, [step, call?.state]);
  if (!call) return null;
  const { transfer, transferredFrom } = call;
  const queue = (state.moving ? state.movingTo : transfer?.queueName) ?? t('offer.unknownQueue');
  const asked = transfer?.kind === 'CONSULT';
  const agent = (consult ?? transfer)?.agentName ?? t('transfer.unknownAgent');
  const failure = asked
    ? t(`transfer.consult.back.${CONSULT_BACK[transfer.reason ?? ''] ?? 'notHeld'}`, { agent })
    : t(transfer?.reason === 'TARGET_NOT_READY' ? 'transfer.notReady' : 'transfer.failed', {
        queue,
      });
  // the Agent asked for it, or the colleague hung up after talking: nothing went wrong
  const expected =
    asked && (transfer.reason === 'AGENT_CANCELLED' || transfer.reason === 'CONSULT_HANGUP');
  const outcome = !ended
    ? null
    : !asked
      ? t(`transfer.${ended}`, { queue })
      : ended === 'agentLeft' && transfer.customerHeldAt
        ? t('transfer.consult.requeued')
        : t(`transfer.consult.${ended}`, { agent });
  return (
    <>
      {consult ? (
        <ConsultSteps
          consult={consult}
          agent={agent}
          held={heldFor(consult.customerHeldAt, now)}
          recorded={!!call.recording}
          section={notice}
        />
      ) : state.moving ? (
        <section
          ref={notice}
          tabIndex={-1}
          className="aw-transfer-notice"
          data-tone="wait"
          role="status"
        >
          <strong>{t('transfer.moving', { queue })}</strong>
          <span>
            {t('transfer.movingHint')}
            {call.recording ? ` ${t('transfer.movingUnrecorded')}` : null}
          </span>
        </section>
      ) : null}
      {state.failed ? (
        <section className="aw-transfer-notice" data-tone={expected ? 'info' : 'alarm'}>
          <strong role={expected ? 'status' : 'alert'}>{failure}</strong>
          <Button size="sm" variant="ghost" onPress={state.dismiss}>
            {t('transfer.dismiss')}
          </Button>
        </section>
      ) : null}
      {ended ? (
        <section
          ref={notice}
          tabIndex={-1}
          className="aw-transfer-notice"
          data-tone="info"
          role="status"
        >
          <strong>{outcome}</strong>
          {ended === 'done' ? <span>{t('transfer.doneHint')}</span> : null}
        </section>
      ) : null}
      {transferredFrom ? (
        <section
          tabIndex={-1}
          className="aw-transfer-notice aw-transfer-from"
          data-tone="info"
          aria-label={t('transfer.fromTitle')}
        >
          <strong>
            {t('transfer.from', {
              agent: transferredFrom.agentName ?? t('transfer.unknownAgent'),
            })}
          </strong>
          {transferredFrom.queueName ? (
            <span>{t('transfer.fromQueue', { queue: transferredFrom.queueName })}</span>
          ) : null}
          {/* a long note scrolls, by keyboard too */}
          {transferredFrom.note ? (
            <p role="group" tabIndex={0} aria-label={t('transfer.fromNote')}>
              {transferredFrom.note}
            </p>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

/** the customer waits while the first Agent calls and talks to the second */
function ConsultSteps({
  consult,
  agent,
  held,
  recorded,
  section,
}: {
  consult: NonNullable<CallTransferState['consult']>;
  agent: string;
  held: number | undefined;
  recorded: boolean;
  section: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('workspace');
  const title = useId();
  const step = CONSULT_STEP[consult.status as keyof typeof CONSULT_STEP];
  const talking = step === 'talking';
  const canReturn = talking || step === 'ringing';
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = Date.now();
  }, [step]);
  return (
    <section
      ref={section}
      tabIndex={-1}
      className="aw-transfer-notice aw-consult"
      data-tone="wait"
      aria-labelledby={title}
    >
      <strong id={title} role="status">
        {t(`transfer.consult.${step}`, { agent })}
      </strong>
      {held === undefined ? null : (
        <span role="timer" className="aw-consult-held">
          {t('transfer.consult.held', { duration: clock(held) })}
        </span>
      )}
      <span>
        {t(talking ? 'transfer.consult.talkingHint' : 'transfer.consult.waitHint')}
        {recorded ? ` ${t('transfer.movingUnrecorded')}` : null}
      </span>
      {canReturn ? (
        <div className="aw-consult-actions">
          {/* first, so that it stays where it is when the colleague answers */}
          <Button
            size="sm"
            variant="secondary"
            isPending={consult.pending === 'return'}
            isDisabled={consult.pending === 'complete'}
            onPress={() => void consult.act('return')}
          >
            {t('transfer.consult.return')}
          </Button>
          {talking ? (
            <Button
              size="sm"
              variant="primary"
              isPending={consult.pending === 'complete'}
              isDisabled={consult.pending === 'return'}
              onPress={() => {
                if (Date.now() - since.current >= SETTLE_MS) void consult.act('complete');
              }}
            >
              {t('transfer.consult.complete')}
            </Button>
          ) : null}
          <span className="aw-transfer-hint">
            {t(talking ? 'transfer.consult.hangupHint' : 'transfer.consult.ringHint', { agent })}
          </span>
        </div>
      ) : null}
      <p role="alert" className="aw-transfer-error">
        {consult.failed
          ? t('transfer.consult.actFailed')
          : talking && held !== undefined && held >= HOLD_WARNING_MS
            ? t('transfer.consult.holdWarning')
            : null}
      </p>
    </section>
  );
}

/** A colleague is calling, or talking to, this Agent about a customer who waits. */
export function ConsultNotice({
  consult,
  api,
  reread,
}: {
  consult: ConsultCall | undefined;
  api: CallTransferApi | undefined;
  reread(): void;
}) {
  const { t } = useTranslation('workspace');
  const title = useId();
  const action = useConsultAction(consult, api, reread);
  const reading = useRef(reread);
  reading.current = reread;
  const id = consult?.id;
  useEffect(() => {
    if (!id) return;
    const timer = setInterval(() => reading.current(), MOVING_REREAD_MS);
    return () => clearInterval(timer);
  }, [id]);
  const notice = useRef<HTMLElement>(null);
  const status = consult?.status;
  const lastStatus = useRef(status);
  useEffect(() => {
    const before = lastStatus.current;
    lastStatus.current = status;
    if (before === status || !before || !focusIsLost()) return;
    // the customer has joined, or the colleague has gone
    const next = status
      ? notice.current
      : (document.querySelector<HTMLElement>('.aw-transfer-from') ??
        document.querySelector<HTMLElement>('.aw-call-caller'));
    next?.focus({ preventScroll: true });
  }, [status]);
  if (!consult) return null;
  const agent = consult.agentName ?? t('transfer.unknownAgent');
  const step =
    consult.status === 'RINGING'
      ? 'incoming'
      : consult.status === 'COMPLETING'
        ? 'receiving'
        : 'asked';
  return (
    <section
      ref={notice}
      tabIndex={-1}
      className="aw-transfer-notice aw-consult"
      data-tone={step === 'receiving' ? 'wait' : 'info'}
      aria-labelledby={title}
    >
      <strong id={title} role="status">
        {t(`transfer.consult.${step}`, { agent })}
      </strong>
      {consult.queueName ? (
        <span>{t('transfer.fromQueue', { queue: consult.queueName })}</span>
      ) : null}
      <span>{t(`transfer.consult.${step}Hint`, { agent })}</span>
      {consult.note ? (
        <p role="group" tabIndex={0} aria-label={t('transfer.fromNote')}>
          {consult.note}
        </p>
      ) : null}
      {step === 'asked' && api ? (
        <div className="aw-consult-actions">
          <Button
            size="sm"
            variant="secondary"
            isPending={!!action.pending}
            onPress={() => void action.act('leave')}
          >
            {t('transfer.consult.leave')}
          </Button>
          <span className="aw-transfer-hint">{t('transfer.consult.leaveHint', { agent })}</span>
        </div>
      ) : null}
      <p role="alert" className="aw-transfer-error">
        {action.failed ? t('transfer.consult.actFailed') : null}
      </p>
    </section>
  );
}

export function TransferPanel({ state }: { state: CallTransferState }) {
  return state.open && state.available && state.supported ? <OpenPanel state={state} /> : null;
}

function OpenPanel({ state }: { state: CallTransferState }) {
  const { t } = useTranslation('workspace');
  const title = useId();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.querySelector('input')?.focus({ preventScroll: true });
  }, []);
  return (
    <section
      ref={panel}
      id={PANEL_ID}
      className="aw-transfer"
      aria-labelledby={title}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.stopPropagation();
        state.show(false);
      }}
    >
      <Tabs
        className="aw-transfer-tabs"
        selectedKey={state.kind}
        onSelectionChange={(kind) => state.look(kind as TransferKind)}
        isDisabled={state.sending}
      >
        <header>
          <h3 id={title}>{t('transfer.title')}</h3>
          <TabList aria-labelledby={title}>
            {state.kinds.map((kind) => (
              <Tab key={kind} id={kind}>
                {t(`transfer.tab.${kind}`)}
              </Tab>
            ))}
          </TabList>
          <Button
            size="sm"
            variant="ghost"
            isDisabled={state.sending}
            onPress={() => state.show(false)}
          >
            {t('transfer.close')}
          </Button>
        </header>
        {state.kinds.map((kind) => (
          <TabPanel key={kind} id={kind} className="aw-transfer-tab">
            {state.kinds.length === 1 ? (
              <p className="aw-transfer-hint">{t(`transfer.only.${kind}`)}</p>
            ) : null}
            <Choices state={state} kind={kind} />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  );
}

function Choices({ state, kind }: { state: CallTransferState; kind: TransferKind }) {
  const { t } = useTranslation('workspace');
  const queues = kind === 'QUEUE';
  const words = queues ? 'transfer' : 'transfer.agents';
  const name = useId();
  const body = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<{ search: string; list: Target[] }>();
  const [failedSearch, setFailedSearch] = useState<string>();
  const [query, setQuery] = useState('');
  const wanted = query.trim();
  // the server looks colleagues up, because there can be more than one list holds
  const search = queues ? '' : wanted;
  // never the answer to other words than those in the field
  const targets = loaded?.search === search ? loaded.list : undefined;
  const loadFailed = failedSearch === search;
  const load = useRef(() => state.targets?.(kind, search));
  load.current = () => state.targets?.(kind, search);
  const round = useRef(0);
  const order = useRef<string[]>([]);
  // a chosen colleague stays chosen while the Agent looks for another one
  const seen = useRef(new Map<string, Target>());
  const focusSearch = () => body.current?.querySelector('input')?.focus({ preventScroll: true });
  const read = () => {
    const current = ++round.current;
    return load.current()?.then(
      (list) => {
        if (current !== round.current) return;
        // what takes calls comes first, but a row never moves under the pointer while the panel is open
        const fresh = list.filter((target) => !order.current.includes(target.id));
        const open = (target: Target) => takesCalls(kind, target);
        order.current.push(
          ...[...fresh.filter(open), ...fresh.filter((target) => !open(target))].map(
            (target) => target.id,
          ),
        );
        for (const target of list) seen.current.set(target.id, target);
        setLoaded({ search, list });
        setFailedSearch(undefined);
      },
      () => {
        if (current === round.current) setFailedSearch(search);
      },
    );
  };
  const searched = useRef(search);
  useEffect(() => {
    const first = searched.current === search;
    searched.current = search;
    const typed = setTimeout(() => void read(), first ? 0 : SEARCH_DELAY_MS);
    const timer = setInterval(() => void read(), TARGETS_REREAD_MS);
    return () => {
      round.current += 1;
      clearTimeout(typed);
      clearInterval(timer);
    };
  }, [search]);
  // a refused choice shows its new state at once
  useEffect(() => {
    if (state.error) void read();
  }, [state.error]);

  const shown = [...(targets ?? [])]
    .filter(
      (target) => !queues || target.name.toLocaleLowerCase().includes(wanted.toLocaleLowerCase()),
    )
    .sort((a, b) => order.current.indexOf(a.id) - order.current.indexOf(b.id));
  const choice = loaded && seen.current.get(state.targetIds[kind] ?? '');
  const chosen = choice && takesCalls(kind, choice) ? choice : undefined;
  // chosen, and no longer free while the Agent was writing
  const gone = chosen ? undefined : choice;
  const settled = !!loaded && !gone;
  useEffect(() => {
    // "Try again" or the send button just went away
    if (loaded && focusIsLost()) focusSearch();
  }, [settled, !!targets]);
  const tooLong = [...state.note.trim()].length > NOTE_MAX;
  return (
    <>
      <div ref={body} className="aw-transfer-body">
        <SearchField
          aria-label={t(`${words}.search`)}
          placeholder={t(`${words}.search`)}
          value={query}
          onChange={setQuery}
        />
        {!targets && loadFailed ? (
          <div className="aw-transfer-load">
            <p role="alert">{t(`${words}.loadFailed`)}</p>
            <Button
              size="sm"
              onPress={() => {
                setFailedSearch(undefined);
                void read();
              }}
            >
              {t('transfer.retry')}
            </Button>
          </div>
        ) : !targets ? (
          <p className="aw-transfer-load" role="status" aria-busy="true">
            {t(wanted && !queues ? 'transfer.agents.searching' : `${words}.loading`)}
          </p>
        ) : shown.length === 0 ? (
          <p className="aw-transfer-load" role="status">
            {t(wanted ? `${words}.noMatch` : `${words}.empty`)}
          </p>
        ) : (
          <fieldset className="aw-transfer-list" disabled={state.sending}>
            <legend className="aw-visually-hidden">{t(`${words}.list`)}</legend>
            {shown.map((target) => (
              <label key={target.id} data-off={takesCalls(kind, target) ? undefined : ''}>
                <input
                  type="radio"
                  name={name}
                  checked={chosen?.id === target.id}
                  disabled={!takesCalls(kind, target)}
                  onChange={() => state.choose(kind, target.id)}
                />
                <span className="aw-transfer-name">
                  {target.name}
                  {'teamName' in target && target.teamName ? (
                    <small>{t('transfer.agents.team', { team: target.teamName })}</small>
                  ) : null}
                </span>
                <span className="aw-transfer-state" data-state={target.state.toLowerCase()}>
                  {'teamName' in target
                    ? t(`transfer.agents.state.${target.state}`)
                    : t(`transfer.state.${target.state}`)}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {chosen && targets && !shown.some((target) => target.id === chosen.id) ? (
          <p className="aw-transfer-hint">{t('transfer.chosen', { name: chosen.name })}</p>
        ) : null}
        {!queues && shown.length >= COLLEAGUES_MAX ? (
          <p className="aw-transfer-hint">{t('transfer.agents.more', { max: COLLEAGUES_MAX })}</p>
        ) : null}
        <TextField
          multiline
          label={t('transfer.note')}
          description={t('transfer.noteHint')}
          errorMessage={t('transfer.noteTooLong', { max: NOTE_MAX })}
          isInvalid={tooLong}
          value={state.note}
          onChange={state.write}
          isDisabled={state.sending}
        />
        {state.recordingPaused && queues ? (
          <p className="aw-transfer-hint">{t('transfer.recordingPaused')}</p>
        ) : null}
      </div>
      <p className="aw-transfer-error" role="alert">
        {state.error
          ? t(state.error === 'notReady' ? `${words}.refused` : `transfer.error.${state.error}`)
          : gone
            ? t(`${words}.gone`, { name: gone.name })
            : null}
      </p>
      <footer>
        <Button
          variant="primary"
          isPending={state.sending}
          isDisabled={!chosen || tooLong}
          // a long name is cut off on the button
          aria-label={
            chosen && !state.sending ? t(`${words}.send`, { name: chosen.name }) : undefined
          }
          onPress={() => chosen && void state.send(kind, chosen)}
        >
          <span className="aw-transfer-send">
            {state.sending
              ? t('transfer.sending')
              : chosen
                ? t(`${words}.send`, { name: chosen.name })
                : t(`${words}.sendNone`)}
          </span>
        </Button>
        {chosen ? <span className="aw-transfer-hint">{t(`${words}.sendHint`)}</span> : null}
      </footer>
    </>
  );
}
