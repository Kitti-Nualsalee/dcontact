/**
 * #604: Supervisor Workspace on the component layer (ADR-028) and i18n — parity with Agent Workspace (D1.15)
 *
 * - inside the new shell (`ui.shell.v2`) it draws no rail/top bar of its own — the shell already has breadcrumb, language and user menu
 * - flag off: keep the old rail/top bar/sign-out button, but the content uses the same components and tokens
 * - narrow screens are read-only (ADR-026 item 8, #48) and every command needs a reason before it is sent
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { navigateWorkspaceView, type WorkspaceView } from './workspace-location.js';
import { useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Dialog,
  Select,
  StatusChip,
  TextField,
  useInShell,
  type AgentStatus,
} from '@d-contact/ui-react';
import type { SupervisorSnapshot, SupervisorWorkspaceApi } from './supervisor-api.js';
import { useShellTokens } from './shell/tokens.js';
import './supervisor-workspace.css';

type AgentState = SupervisorSnapshot['agents'][number]['state'];
type ForcedState = 'OFFLINE' | 'AVAILABLE' | 'BREAK';
const FORCED_STATES: readonly ForcedState[] = ['OFFLINE', 'AVAILABLE', 'BREAK'];

type MutationDraft =
  | { kind: 'agent'; id: string; label: string; state: ForcedState; reason: string }
  | { kind: 'queue'; id: string; label: string; isActive: boolean; reason: string };

// status colors come from the agent status tokens — the translated text is always in the chip (color is never the only carrier of meaning)
const STATE_CHIP: Record<AgentState, AgentStatus> = {
  OFFLINE: 'offline',
  AVAILABLE: 'available',
  RESERVED: 'busy',
  BUSY: 'busy',
  ACW: 'acw',
  BREAK: 'break',
};

/** m:ss */
const waited = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

export interface SupervisorWorkspaceProps {
  api: SupervisorWorkspaceApi;
  tenantLabel?: string;
  onSignOut?: () => void;
  /** #1158 false while the agent view is shown in the same document: stop polling until shown again */
  active?: boolean;
}

/** the token comes before the content (same as WorkspaceApp) — both flag states use the new components */
export function SupervisorWorkspace(props: SupervisorWorkspaceProps) {
  const tokensReady = useShellTokens();
  if (!tokensReady) return null;
  return <SupervisorLive {...props} />;
}

function SupervisorLive({
  api,
  tenantLabel = 'D-Contact',
  onSignOut,
  active: shown = true,
}: SupervisorWorkspaceProps) {
  const { t } = useTranslation('supervisor');
  const inShell = useInShell();
  const [snapshot, setSnapshot] = useState<SupervisorSnapshot>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [desktopControls, setDesktopControls] = useState(() => window.innerWidth >= 760);
  const [mutation, setMutation] = useState<MutationDraft>();
  const [mutationState, setMutationState] = useState<'idle' | 'pending' | 'confirmed' | 'rejected'>(
    'idle',
  );

  const snapshotRequest = useRef(0);
  const mutationPending = useRef(false);

  // #684: the Supervisor reads live state every 5 seconds without holding a lease/SIP or contending for the agent socket (ADR-026).
  // no overlapping requests, and an answer from before a mutation may not overwrite the snapshot confirmed after the command.
  useEffect(() => {
    if (!shown) return;
    let active = true;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || mutationPending.current) return;
      inFlight = true;
      const requestId = ++snapshotRequest.current;
      try {
        const next = await api.snapshot();
        if (active && requestId === snapshotRequest.current) {
          setSnapshot(next);
          setLoadFailed(false);
        }
      } catch {
        if (active && requestId === snapshotRequest.current) setLoadFailed(true);
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = window.setInterval(refreshVisible, 5_000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [api, shown]);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 760px)');
    const update = () => setDesktopControls(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  // stored as keys and translated at render — the list follows a language switch without recomputing
  const risks = useMemo(() => {
    if (!snapshot) return [];
    return [
      ...snapshot.queues
        .filter((queue) => !queue.isActive)
        .map((queue) => ({
          key: `queue:${queue.id}`,
          title: 'risk.queueInactive' as const,
          detail: queue.name,
        })),
      ...snapshot.interactions
        .filter((interaction) => interaction.state === 'WRAPUP')
        .map((interaction) => ({
          key: `wrapup:${interaction.id}`,
          title: 'risk.wrapup' as const,
          detail: interaction.id,
        })),
    ];
  }, [snapshot]);

  const submitMutation = async () => {
    if (!mutation || !mutation.reason.trim()) return;
    mutationPending.current = true;
    ++snapshotRequest.current;
    setMutationState('pending');
    setMutation(undefined);
    const commandId = crypto.randomUUID();
    try {
      if (mutation.kind === 'agent') {
        await api.forceAgentState({
          agentId: mutation.id,
          state: mutation.state,
          reason: mutation.reason.trim(),
          commandId,
        });
      } else {
        await api.setQueueAvailability({
          queueId: mutation.id,
          isActive: mutation.isActive,
          reason: mutation.reason.trim(),
          commandId,
        });
      }
      const authoritative = await api.snapshot();
      setSnapshot(authoritative);
      setLoadFailed(false);
      setMutationState('confirmed');
    } catch {
      setMutationState('rejected');
    } finally {
      mutationPending.current = false;
    }
  };

  const statusChips = (
    <div className="sv-status" aria-label={t('status.label')}>
      <StatusChip status="neutral">
        {t('status.sequence', { sequence: snapshot?.sequence ?? '—' })}
      </StatusChip>
      <span className="sv-narrow-readonly">
        <StatusChip status="info">{t('status.narrowReadonly')}</StatusChip>
      </span>
      {onSignOut && !inShell ? (
        <Button size="sm" variant="ghost" onPress={onSignOut}>
          {t('status.signOut')}
        </Button>
      ) : null}
    </div>
  );

  const content = (
    <>
      <header className="sv-heading">
        <div>
          <p className="sv-eyebrow">{t('heading.eyebrow')}</p>
          <h1>{t('heading.title')}</h1>
          <p className="sv-lede">{t('heading.lede')}</p>
        </div>
        <div className="sv-heading-side">
          <Badge tone="accent">{t('heading.phase')}</Badge>
          {inShell ? statusChips : null}
        </div>
      </header>

      {loadFailed ? (
        <p className="sv-warning" role="status">
          {t('snapshot.loadFailed')}
        </p>
      ) : null}

      <div className="sv-mutation-status" aria-live="polite">
        {mutationState === 'pending' ? t('mutation.pending') : null}
        {mutationState === 'confirmed' ? t('mutation.confirmed') : null}
        {mutationState === 'rejected' ? t('mutation.rejected') : null}
      </div>

      <section className="sv-pulse" aria-label={t('pulse.label')}>
        <article className="sv-metric sv-metric-risk">
          <span>{t('pulse.risks')}</span>
          <strong>{risks.length}</strong>
        </article>
        <article className="sv-metric">
          <span>{t('pulse.interactions')}</span>
          <strong>{snapshot?.interactions.length ?? 0}</strong>
        </article>
        <article className="sv-metric">
          <span>{t('pulse.agents')}</span>
          <strong>{snapshot?.agents.length ?? 0}</strong>
        </article>
      </section>

      <section className="sv-grid">
        <article className="sv-panel sv-panel-risk">
          <p className="sv-step">{t('risk.step')}</p>
          <h2>{t('risk.title')}</h2>
          <ul aria-label={t('risk.listLabel')} className="sv-list">
            {risks.length > 0 ? (
              risks.map((risk) => (
                <li key={risk.key} className="sv-risk">
                  <strong>{t(risk.title)}</strong>
                  <span>{risk.detail}</span>
                </li>
              ))
            ) : (
              <li className="sv-empty">{t('risk.empty')}</li>
            )}
          </ul>
        </article>

        {snapshot?.held ? (
          <article className="sv-panel">
            <p className="sv-step">{t('held.step')}</p>
            <h2>{t('held.title')}</h2>
            <ul className="sv-list" aria-label={t('held.title')}>
              {snapshot.held.map((customer) => (
                <li key={customer.id} className="sv-row">
                  <span className="sv-row-main">
                    {t(`held.${customer.stage}`, {
                      agent: customer.agentName ?? t('held.unknownAgent'),
                      colleague: customer.colleagueName ?? t('held.unknownAgent'),
                      queue: customer.queueName ?? t('held.unknownQueue'),
                    })}
                  </span>
                  <strong>{t('held.time', { time: waited(customer.heldSeconds) })}</strong>
                </li>
              ))}
              {snapshot.held.length === 0 ? <li className="sv-empty">{t('held.empty')}</li> : null}
            </ul>
          </article>
        ) : null}

        <article className="sv-panel">
          <p className="sv-step">{t('agents.step')}</p>
          <h2>{t('agents.title')}</h2>
          <ul className="sv-list">
            {(snapshot?.agents ?? []).map((agent) => (
              <li key={agent.id} className="sv-row">
                <span className="sv-row-main">
                  <strong>{agent.displayName}</strong>
                  <small>{t('agents.extension', { extension: agent.extension ?? '—' })}</small>
                </span>
                <span className="sv-row-actions">
                  <StatusChip status={STATE_CHIP[agent.state]}>
                    {t(`agentState.${agent.state}`)}
                  </StatusChip>
                  {desktopControls && (FORCED_STATES as readonly string[]).includes(agent.state) ? (
                    <Button
                      size="sm"
                      isDisabled={loadFailed || mutationState === 'pending'}
                      aria-label={t('agents.changeFor', { name: agent.displayName })}
                      onPress={() => {
                        setMutationState('idle');
                        setMutation({
                          kind: 'agent',
                          id: agent.id,
                          label: agent.displayName,
                          state: agent.state === 'BREAK' ? 'AVAILABLE' : 'BREAK',
                          reason: '',
                        });
                      }}
                    >
                      {t('agents.change')}
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
            {snapshot && snapshot.agents.length === 0 ? (
              <li className="sv-empty">{t('agents.empty')}</li>
            ) : null}
          </ul>
        </article>

        <article className="sv-panel">
          <p className="sv-step">{t('queues.step')}</p>
          <h2>{t('queues.title')}</h2>
          <ul className="sv-list">
            {(snapshot?.queues ?? []).map((queue) => (
              <li key={queue.id} className="sv-row">
                <span className="sv-row-main">
                  <strong>{queue.name}</strong>
                  <small>{queue.isActive ? t('queues.active') : t('queues.inactive')}</small>
                </span>
                {desktopControls ? (
                  <Button
                    size="sm"
                    isDisabled={loadFailed || mutationState === 'pending'}
                    aria-label={
                      queue.isActive
                        ? t('queues.closeFor', { name: queue.name })
                        : t('queues.openFor', { name: queue.name })
                    }
                    onPress={() => {
                      setMutationState('idle');
                      setMutation({
                        kind: 'queue',
                        id: queue.id,
                        label: queue.name,
                        isActive: !queue.isActive,
                        reason: '',
                      });
                    }}
                  >
                    {queue.isActive ? t('queues.close') : t('queues.open')}
                  </Button>
                ) : null}
              </li>
            ))}
            {snapshot && snapshot.queues.length === 0 ? (
              <li className="sv-empty">{t('queues.empty')}</li>
            ) : null}
          </ul>
        </article>
      </section>

      <ConfirmMutation
        mutation={mutation}
        onChange={setMutation}
        onCancel={() => setMutation(undefined)}
        onSubmit={() => void submitMutation()}
      />
    </>
  );

  if (inShell) return <div className="sv-root sv-in-shell">{content}</div>;

  return (
    <div className="sv-root supervisor-shell">
      <aside className="product-rail" aria-label={t('legacy.railLabel')}>
        <img className="product-mark" src="/d-contact-icon-64.png" alt={t('legacy.logoAlt')} />
        <button
          type="button"
          aria-label={t('legacy.agentWorkspace')}
          onClick={() => navigate('agent')}
        >
          02
        </button>
        <button type="button" className="active" aria-label={t('legacy.supervisorWorkspace')}>
          03
        </button>
      </aside>
      <section className="supervisor-main">
        <header className="topbar">
          <div className="identity-strip">
            <span className="tenant">{tenantLabel}</span>
            <strong>{t('legacy.title')}</strong>
          </div>
          {statusChips}
        </header>
        <main className="sv-legacy-main">{content}</main>
      </section>
    </div>
  );
}

function ConfirmMutation({
  mutation,
  onChange,
  onCancel,
  onSubmit,
}: {
  mutation: MutationDraft | undefined;
  onChange: (next: MutationDraft) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation('supervisor');
  // keep the latest value during the closing animation — the dialog does not flash blank
  const [shown, setShown] = useState(mutation);
  useEffect(() => {
    if (mutation) setShown(mutation);
  }, [mutation]);
  const draft = mutation ?? shown;
  if (!draft) return null;

  const title =
    draft.kind === 'agent'
      ? t('confirm.agentTitle', { name: draft.label })
      : draft.isActive
        ? t('confirm.openQueueTitle', { name: draft.label })
        : t('confirm.closeQueueTitle', { name: draft.label });
  const submitLabel =
    draft.kind === 'agent'
      ? t('confirm.agentSubmit')
      : draft.isActive
        ? t('confirm.openQueueSubmit')
        : t('confirm.closeQueueSubmit');

  return (
    <Dialog
      role="alertdialog"
      title={title}
      isOpen={mutation !== undefined}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      footer={() => (
        <>
          <Button onPress={onCancel}>{t('confirm.cancel')}</Button>
          <Button variant="primary" isDisabled={!draft.reason.trim()} onPress={onSubmit}>
            {submitLabel}
          </Button>
        </>
      )}
    >
      <div className="sv-confirm">
        {draft.kind === 'agent' ? (
          <Select
            label={t('confirm.newState')}
            selectedKey={draft.state}
            onSelectionChange={(key) => onChange({ ...draft, state: key as ForcedState })}
            options={FORCED_STATES.map((state) => ({ id: state, label: t(`agentState.${state}`) }))}
          />
        ) : null}
        <TextField
          multiline
          isRequired
          label={t('confirm.reason')}
          maxLength={240}
          value={draft.reason}
          onChange={(reason) => onChange({ ...draft, reason })}
        />
        <p className="sv-impact">{t('confirm.impact')}</p>
      </div>
    </Dialog>
  );
}

/** #1158 in place: the agent view underneath keeps its call and lease */
function navigate(view: WorkspaceView): void {
  navigateWorkspaceView(view);
}
