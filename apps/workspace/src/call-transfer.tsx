import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, SearchField, TextField } from '@d-contact/ui-react';
import { AgentApiError } from './agent-api-error.js';
import './call-transfer.css';

/** #1267 a queue the call can be sent to; only FREE and BUSY take it */
export interface TransferTarget {
  id: string;
  name: string;
  state: 'FREE' | 'BUSY' | 'CLOSED' | 'UNSTAFFED' | 'OFF';
}

/** the Agent's latest request on the call in hand, as the server has it */
export interface CallTransfer {
  id: string;
  status: string;
  reason: string | null;
  queueName: string | null;
}

/** who sent the call here; the note comes once the Agent has answered */
export interface TransferredFrom {
  agentName: string | null;
  queueName: string | null;
  note: string | null;
}

export interface TransferRequest {
  transferId: string;
  targetQueueId: string;
  note?: string;
}

export interface CallTransferApi {
  targets(interactionId: string): Promise<TransferTarget[]>;
  request(
    interactionId: string,
    request: TransferRequest,
  ): Promise<{ status: string; reason?: string }>;
}

export interface TransferableCall {
  id: string;
  state: string;
  /** absent: this call is outside what can be transferred at all, so there is no button */
  transferable?: boolean;
  transfer?: CallTransfer;
  transferredFrom?: TransferredFrom;
  recording?: { paused: boolean };
}

const NOTE_MAX = 1000;
const TARGETS_REREAD_MS = 10_000;
const MOVING_REREAD_MS = 1_000;

const takesCalls = (target: TransferTarget) => target.state === 'FREE' || target.state === 'BUSY';

type SendError = 'notReady' | 'notActive' | 'unknown';

/**
 * Sends the call in hand to another queue. What happened is what the snapshot says; this only holds what the Agent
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
    targetId?: string;
    note?: string;
    sending?: boolean;
    error?: SendError;
    /** kept until the server answers, so that asking again is the same request */
    pending?: { transferId: string; targetId: string };
    /** taken by the server; the customer is on the way even before a snapshot says so */
    accepted?: { transferId: string; queueName: string };
    /** the failed request the Agent has read */
    seen?: string;
  }>();
  const own = local && local.id === id ? local : undefined;
  const change = (values: Partial<NonNullable<typeof local>>) => {
    if (!id) return;
    setLocal((last) => ({ ...(last?.id === id ? last : {}), ...values, id }));
  };
  const transfer = call?.transfer;
  const awaited = !!own?.accepted && own.accepted.transferId !== transfer?.id;
  const moving = !!id && (awaited || transfer?.status === 'REQUESTED');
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

  return {
    available: !!api && !!id && call?.transferable !== undefined,
    supported: call?.transferable === true,
    moving,
    movingTo: awaited ? own.accepted?.queueName : transfer?.queueName,
    open: !!own?.open && !moving && !landed,
    targetId: own?.targetId,
    note: own?.note ?? '',
    sending: !!own?.sending,
    error: own?.error,
    failed: !!id && transfer?.status === 'FAILED' && own?.seen !== transfer.id,
    transfer,
    show(open: boolean) {
      // the answer is shown in the panel
      if (own?.sending) return;
      change({ open, error: undefined, ...(transfer ? { seen: transfer.id } : {}) });
    },
    dismiss: () => change({ seen: transfer?.id }),
    choose: (targetId: string) => change({ targetId, error: undefined }),
    write: (note: string) => change({ note }),
    async send({ id: targetId, name }: TransferTarget) {
      if (!api || !id || own?.sending) return;
      const note = (own?.note ?? '').trim();
      const pending =
        own?.pending?.targetId === targetId
          ? own.pending
          : { transferId: crypto.randomUUID(), targetId };
      change({ sending: true, error: undefined, pending });
      const settle = (values: Partial<NonNullable<typeof local>>) =>
        setLocal((last) => (last?.id === id ? { ...last, sending: false, ...values } : last));
      try {
        const answer = await api.request(id, {
          transferId: pending.transferId,
          targetQueueId: targetId,
          ...(note ? { note } : {}),
        });
        // the panel stays open with the note, so another queue is one choice away
        if (answer.status === 'FAILED')
          settle({ error: 'notReady', pending: undefined, seen: pending.transferId });
        else
          settle({
            open: false,
            pending: undefined,
            accepted: { transferId: pending.transferId, queueName: name },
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
    targets: api && id ? () => api.targets(id) : undefined,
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
      {state.supported ? null : <span className="aw-call-meta">{t('transfer.notSupported')}</span>}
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

/** what became of the Agent's request, and who sent the call here */
export function TransferNotice({
  state,
  call,
}: {
  state: CallTransferState;
  call: TransferableCall | undefined;
}) {
  const { t } = useTranslation('workspace');
  const notice = useRef<HTMLElement>(null);
  const status = call?.state === 'WRAPUP' ? call.transfer?.status : undefined;
  const ended = ENDED[status ?? ''];
  const step = state.moving ? 'moving' : state.failed ? 'failed' : ended ? 'ended' : 'none';
  const lastStep = useRef(step);
  useEffect(() => {
    const before = lastStep.current;
    lastStep.current = step;
    if (before === step || !focusIsLost()) return;
    if (step === 'moving' || step === 'ended') notice.current?.focus({ preventScroll: true });
    else if (call?.state === 'ACTIVE') focusTransferButton();
  }, [step, call?.state]);
  if (!call) return null;
  const { transfer, transferredFrom } = call;
  const queue = (state.moving ? state.movingTo : transfer?.queueName) ?? t('offer.unknownQueue');
  return (
    <>
      {state.moving ? (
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
        <section className="aw-transfer-notice" data-tone="alarm">
          <strong role="alert">
            {t(transfer?.reason === 'TARGET_NOT_READY' ? 'transfer.notReady' : 'transfer.failed', {
              queue,
            })}
          </strong>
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
          <strong>{t(`transfer.${ended}`, { queue })}</strong>
          {ended === 'done' ? <span>{t('transfer.doneHint')}</span> : null}
        </section>
      ) : null}
      {transferredFrom ? (
        <section
          className="aw-transfer-notice"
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

export function TransferPanel({ state }: { state: CallTransferState }) {
  return state.open && state.available && state.supported ? <OpenPanel state={state} /> : null;
}

function OpenPanel({ state }: { state: CallTransferState }) {
  const { t } = useTranslation('workspace');
  const title = useId();
  const name = useId();
  const panel = useRef<HTMLElement>(null);
  const [targets, setTargets] = useState<TransferTarget[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [query, setQuery] = useState('');
  const load = useRef(state.targets);
  load.current = state.targets;
  const alive = useRef(true);
  const order = useRef<string[]>([]);
  const focusSearch = () => panel.current?.querySelector('input')?.focus({ preventScroll: true });
  const read = () =>
    load.current?.().then(
      (list) => {
        if (!alive.current) return;
        // queues that take calls come first, but a row never moves under the pointer while the panel is open
        const fresh = list.filter((target) => !order.current.includes(target.id));
        order.current.push(
          ...[...fresh.filter(takesCalls), ...fresh.filter((target) => !takesCalls(target))].map(
            (target) => target.id,
          ),
        );
        setTargets(list);
        setLoadFailed(false);
      },
      () => {
        if (alive.current) setLoadFailed(true);
      },
    );
  useEffect(() => {
    alive.current = true;
    focusSearch();
    void read();
    const timer = setInterval(() => void read(), TARGETS_REREAD_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, []);
  // a refused queue shows its new state at once
  useEffect(() => {
    if (state.error) void read();
  }, [state.error]);

  const wanted = query.trim().toLocaleLowerCase();
  const shown = [...(targets ?? [])]
    .filter((target) => target.name.toLocaleLowerCase().includes(wanted))
    .sort((a, b) => order.current.indexOf(a.id) - order.current.indexOf(b.id));
  const chosen = targets?.find((target) => target.id === state.targetId && takesCalls(target));
  // chosen, and closed while the Agent was writing
  const gone = targets?.find((target) => target.id === state.targetId && !takesCalls(target));
  const settled = !!targets && !gone;
  useEffect(() => {
    // "Try again" or the send button just went away
    if (targets && focusIsLost()) focusSearch();
  }, [settled, !!targets]);
  const tooLong = [...state.note.trim()].length > NOTE_MAX;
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
      <header>
        <h3 id={title}>{t('transfer.title')}</h3>
        <Button
          size="sm"
          variant="ghost"
          isDisabled={state.sending}
          onPress={() => state.show(false)}
        >
          {t('transfer.close')}
        </Button>
      </header>
      <div className="aw-transfer-body">
        <SearchField
          aria-label={t('transfer.search')}
          placeholder={t('transfer.search')}
          value={query}
          onChange={setQuery}
        />
        {!targets && loadFailed ? (
          <div className="aw-transfer-load">
            <p role="alert">{t('transfer.loadFailed')}</p>
            <Button size="sm" onPress={() => void read()}>
              {t('transfer.retry')}
            </Button>
          </div>
        ) : !targets ? (
          <p className="aw-transfer-load" role="status" aria-busy="true">
            {t('transfer.loading')}
          </p>
        ) : shown.length === 0 ? (
          <p className="aw-transfer-load" role="status">
            {t(targets.length ? 'transfer.noMatch' : 'transfer.empty')}
          </p>
        ) : (
          <fieldset className="aw-transfer-list" disabled={state.sending}>
            <legend className="aw-visually-hidden">{t('transfer.queues')}</legend>
            {shown.map((target) => (
              <label key={target.id} data-off={takesCalls(target) ? undefined : ''}>
                <input
                  type="radio"
                  name={name}
                  checked={chosen?.id === target.id}
                  disabled={!takesCalls(target)}
                  onChange={() => state.choose(target.id)}
                />
                <span className="aw-transfer-name">{target.name}</span>
                <span className="aw-transfer-state" data-state={target.state.toLowerCase()}>
                  {t(`transfer.state.${target.state}`)}
                </span>
              </label>
            ))}
          </fieldset>
        )}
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
        {state.recordingPaused ? (
          <p className="aw-transfer-hint">{t('transfer.recordingPaused')}</p>
        ) : null}
      </div>
      <p className="aw-transfer-error" role="alert">
        {state.error
          ? t(`transfer.error.${state.error}`)
          : gone
            ? t('transfer.gone', { queue: gone.name })
            : null}
      </p>
      <footer>
        <Button
          variant="primary"
          isPending={state.sending}
          isDisabled={!chosen || tooLong}
          onPress={() => chosen && void state.send(chosen)}
        >
          {state.sending
            ? t('transfer.sending')
            : chosen
              ? t('transfer.send', { queue: chosen.name })
              : t('transfer.sendNone')}
        </Button>
        {chosen ? <span className="aw-transfer-hint">{t('transfer.sendHint')}</span> : null}
      </footer>
    </section>
  );
}
