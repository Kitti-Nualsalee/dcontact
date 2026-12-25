/**
 * #1201 round 2: the "Results" panel — what the flow did with real chats (ADR-042 §5.11, §5.12).
 * It replaces the step settings while open, like "Try the flow". Picking a chat draws its path on the
 * canvas. The server keeps runs 30 days after they end and only gives an Admin what the customer typed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { FlowDocumentV1, FlowTraceEntry } from '@d-contact/flow-engine';
import { Badge, Button, Select, Tab, TabList, TabPanel, Tabs } from '@d-contact/ui-react';
import {
  FlowApiError,
  type FlowApi,
  type FlowEntry,
  type FlowRunDetail,
  type FlowRunItem,
  type FlowRunOutcome,
  type FlowRunSummary,
  type FlowVersionSummary,
} from './api.js';
import { formatTime, nodeName, portLabel, type FlowT } from './labels.js';
import { findNode } from './model.js';
import { traceTrail, type FlowTrail } from './simulator.js';

const PERIODS = [1, 7, 30] as const;
const ALL = 'all';
const ERROR_PORTS = ['failed', 'timeout', 'noMatch'] as const;
type OutcomeFilter = FlowRunOutcome | 'IN_PROGRESS' | typeof ALL;
const FILTERS: OutcomeFilter[] = [
  ALL,
  'QUEUED',
  'ENDED',
  'TRANSFERRED',
  'ABANDONED',
  'FAILED',
  'IN_PROGRESS',
];

const TONE: Record<
  FlowRunOutcome | 'IN_PROGRESS',
  'success' | 'info' | 'attention' | 'critical' | 'neutral'
> = {
  QUEUED: 'success',
  ENDED: 'info',
  TRANSFERRED: 'info',
  ABANDONED: 'attention',
  FAILED: 'critical',
  IN_PROGRESS: 'neutral',
};

type Load<T> = { status: 'loading' } | { status: 'error' } | { status: 'ready'; value: T };

function percent(part: number, total: number): number {
  return total === 0 ? 0 : Math.round((part / total) * 100);
}

function stepName(t: FlowT, document: FlowDocumentV1, nodeId: string | null): string {
  if (!nodeId) return '—';
  if (nodeId === document.trigger.nodeId) return t('node.TRIGGER');
  const node = findNode(document, nodeId);
  return node ? nodeName(t, node) : nodeId;
}

function eventText(t: FlowT, entry: FlowTraceEntry): string | null {
  if (!entry.note) return null;
  if (entry.note.startsWith('failed:')) {
    const reason = entry.note.slice('failed:'.length);
    return t('runs.event.failed', { reason: t(`runs.reason.${reason}`, { defaultValue: reason }) });
  }
  return t(`runs.event.${entry.note}`, { defaultValue: entry.note });
}

export function RunsPanel({
  api,
  flowId,
  document,
  shownVersion,
  versions,
  entries,
  onTrail,
  onGoTo,
  initialRunId,
  onOpenVersion,
  onClose,
}: {
  api: FlowApi;
  flowId: string;
  document: FlowDocumentV1;
  shownVersion: FlowVersionSummary;
  versions: FlowVersionSummary[];
  entries: FlowEntry[];
  onTrail: (trail: FlowTrail | null) => void;
  onGoTo: (nodeId: string) => void;
  /** a chat to show at once (it was open before the editor switched to its version) */
  initialRunId?: string | null;
  onOpenVersion: (versionId: string, runId: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const language = i18n.language;
  const ran = versions.filter((version) => version.status !== 'DRAFT');
  const [days, setDays] = useState<number>(7);
  const [scope, setScope] = useState<string>(
    shownVersion.status !== 'DRAFT' ? shownVersion.id : ALL,
  );
  const versionId = scope === ALL ? undefined : scope;
  const [tab, setTab] = useState<'summary' | 'runs'>(initialRunId ? 'runs' : 'summary');
  const [summary, setSummary] = useState<Load<FlowRunSummary>>({ status: 'loading' });
  const [filter, setFilter] = useState<OutcomeFilter>(ALL);
  const [list, setList] = useState<
    Load<{ items: FlowRunItem[]; nextCursor: string | null }> & { more?: boolean }
  >({ status: 'loading' });
  const [picked, setPicked] = useState<{
    id: string;
    run: Load<FlowRunDetail>;
    /** the server no longer keeps it */
    gone?: boolean;
  } | null>(null);
  const backButton = useRef<HTMLDivElement>(null);
  // after "Show more", focus moves to the first row that arrived
  const firstNew = useRef<number | null>(null);
  const rowsList = useRef<HTMLUListElement>(null);
  const pickedFrom = useRef<string | null>(null);

  const loadSummary = useCallback(() => {
    setSummary({ status: 'loading' });
    api.runSummary(flowId, { days, versionId }).then(
      (value) => setSummary({ status: 'ready', value }),
      () => setSummary({ status: 'error' }),
    );
  }, [api, flowId, days, versionId]);

  const loadList = useCallback(
    (cursor?: string) => {
      setList((current) => {
        if (cursor && current.status === 'ready') {
          firstNew.current = current.value.items.length;
          return { ...current, more: true };
        }
        return { status: 'loading' };
      });
      api
        .runs(flowId, {
          days,
          versionId,
          ...(filter !== ALL ? { outcome: filter } : {}),
          ...(cursor ? { cursor } : {}),
        })
        .then(
          (page) =>
            setList((current) => ({
              status: 'ready',
              value: {
                items:
                  cursor && current.status === 'ready'
                    ? [...current.value.items, ...page.items]
                    : page.items,
                nextCursor: page.nextCursor,
              },
            })),
          () => setList({ status: 'error' }),
        );
    },
    [api, flowId, days, versionId, filter],
  );

  useEffect(loadSummary, [loadSummary]);
  useEffect(() => {
    if (list.status !== 'ready' || list.more || firstNew.current === null) return;
    const index = firstNew.current;
    firstNew.current = null;
    rowsList.current?.querySelectorAll<HTMLButtonElement>('.flow-runs-row')[index]?.focus();
  }, [list]);
  useEffect(() => loadList(), [loadList]);
  useEffect(() => {
    if (initialRunId) openRun(initialRunId);
  }, []); // the chat carried over opens once

  // the canvas draws the picked chat's path; nothing while none is picked
  useEffect(() => {
    if (picked?.run.status !== 'ready') {
      onTrail(null);
      return;
    }
    const run = picked.run.value;
    onTrail(traceTrail(document, run.trace, run.outcome ? null : run.nodeId));
  }, [picked, document, onTrail]);
  useEffect(() => () => onTrail(null), [onTrail]);

  const openRun = (id: string) => {
    pickedFrom.current = id;
    setPicked({ id, run: { status: 'loading' } });
    api.run(flowId, id).then(
      (value) =>
        setPicked((current) =>
          current?.id === id ? { id, run: { status: 'ready', value } } : current,
        ),
      (error: unknown) =>
        setPicked((current) =>
          current?.id === id
            ? {
                id,
                run: { status: 'error' },
                ...(error instanceof FlowApiError && error.status === 404 ? { gone: true } : {}),
              }
            : current,
        ),
    );
  };

  const pickedId = picked?.id ?? null;
  // moving into a chat puts focus on "Back"; coming back puts it on the row that opened it
  useEffect(() => {
    if (picked) {
      backButton.current?.querySelector('button')?.focus();
      return;
    }
    const from = pickedFrom.current;
    if (!from) return;
    window.document.getElementById(`flow-run-${from}`)?.focus();
  }, [pickedId]);

  const outcomeLabel = (outcome: FlowRunOutcome | null) =>
    t(`runs.outcome.${outcome ?? 'IN_PROGRESS'}`);
  const entryName = (id: string) => entries.find((entry) => entry.id === id)?.name ?? '—';

  const goToButton = (nodeId: string, children: React.ReactNode) => {
    const known = nodeId === document.trigger.nodeId || findNode(document, nodeId) !== undefined;
    return known ? (
      <button type="button" className="flow-sim-step" onClick={() => onGoTo(nodeId)}>
        {children}
      </button>
    ) : (
      <span className="flow-sim-step">
        {children}
        <span className="flows-muted">{t('runs.removedStep')}</span>
      </span>
    );
  };

  const controls = (
    <div className="flows-grid-2">
      <Select
        label={t('runs.period')}
        selectedKey={String(days)}
        onSelectionChange={(key) => setDays(Number(key))}
        options={PERIODS.map((count) => ({
          id: String(count),
          label: t('runs.days', { count }),
        }))}
      />
      <Select
        label={t('runs.scope')}
        selectedKey={scope}
        onSelectionChange={(key) => setScope(String(key))}
        options={[
          { id: ALL, label: t('runs.allVersions') },
          ...ran.map((version) => ({
            id: version.id,
            label: t('runs.versionOption', { version: version.version }),
          })),
        ]}
      />
    </div>
  );

  const failedBanner = (retry: () => void) => (
    <div className="flows-banner flows-banner-critical" role="alert">
      <span>{t('runs.failed')}</span>
      <Button size="sm" variant="secondary" onPress={retry}>
        {t('runs.retry')}
      </Button>
    </div>
  );

  const summaryBody = () => {
    if (summary.status === 'loading') return <p role="status">{t('runs.loading')}</p>;
    if (summary.status === 'error') return failedBanner(loadSummary);
    const s = summary.value;
    if (s.total === 0) return <p className="flows-muted">{t('runs.empty')}</p>;
    const rows: { key: FlowRunOutcome | 'IN_PROGRESS'; count: number }[] = [
      { key: 'QUEUED', count: s.outcomes.QUEUED },
      { key: 'ENDED', count: s.outcomes.ENDED },
      // #1372 6d an older API leaves it out
      { key: 'TRANSFERRED', count: s.outcomes.TRANSFERRED ?? 0 },
      { key: 'ABANDONED', count: s.outcomes.ABANDONED },
      { key: 'FAILED', count: s.outcomes.FAILED },
      ...(s.inProgress > 0 ? [{ key: 'IN_PROGRESS' as const, count: s.inProgress }] : []),
    ];
    const left = s.stoppedAt.filter((row) => row.outcome === 'ABANDONED');
    const errorRows = s.steps
      .map((step) => ({
        nodeId: step.nodeId,
        ports: ERROR_PORTS.filter((port) => (step.ports[port] ?? 0) > 0).map((port) => ({
          port,
          count: step.ports[port]!,
        })),
        failed: Math.max(
          step.failures ?? 0,
          s.stoppedAt.find((row) => row.nodeId === step.nodeId && row.outcome === 'FAILED')?.runs ??
            0,
        ),
      }))
      .filter((row) => row.ports.length > 0 || row.failed);
    const visited = [...s.steps].filter((step) => step.runs > 0).sort((a, b) => b.runs - a.runs);
    const portText = (nodeId: string, port: string) => {
      const node = findNode(document, nodeId);
      return node ? portLabel(t, node, port, language) : t(`port.${port}`, { defaultValue: port });
    };
    return (
      <>
        <p className="flow-runs-total">{t('runs.total', { count: s.total })}</p>
        <dl className="flow-runs-outcomes">
          {rows.map((row) => (
            <div key={row.key}>
              <dt>
                <Badge tone={TONE[row.key]}>{t(`runs.outcome.${row.key}`)}</Badge>
              </dt>
              <dd>
                <strong>{row.count}</strong>{' '}
                <span className="flows-muted">
                  {t('runs.share', { percent: percent(row.count, s.total) })}
                </span>
              </dd>
            </div>
          ))}
        </dl>
        {s.outcomes.FAILED > 0 ? (
          <p className="flows-muted">
            {t('runs.outcomeHelpLine', {
              outcome: t('runs.outcome.FAILED'),
              help: t('runs.outcomeHelp.FAILED'),
            })}
          </p>
        ) : null}
        <section aria-labelledby="flow-runs-left">
          <h3 id="flow-runs-left" className="flow-runs-heading">
            {t('runs.leftAt')}
          </h3>
          {left.length === 0 ? (
            <p className="flows-muted">{t('runs.leftAtNone')}</p>
          ) : (
            <ul className="flow-runs-list">
              {left.map((row) => (
                <li key={row.nodeId}>
                  {goToButton(
                    row.nodeId,
                    <>
                      <span>{stepName(t, document, row.nodeId)}</span>
                      <span className="flows-muted">{t('runs.total', { count: row.runs })}</span>
                    </>,
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="flow-runs-errors">
          <h3 id="flow-runs-errors" className="flow-runs-heading">
            {t('runs.errors')}
          </h3>
          {errorRows.length === 0 ? (
            <p className="flows-muted">{t('runs.errorsNone')}</p>
          ) : (
            <ul className="flow-runs-list">
              {errorRows.map((row) => (
                <li key={row.nodeId}>
                  {goToButton(
                    row.nodeId,
                    <>
                      <span>{stepName(t, document, row.nodeId)}</span>
                      <span className="flows-muted">
                        {[
                          ...row.ports.map((item) =>
                            t('runs.errorLine', {
                              port: portText(row.nodeId, item.port),
                              count: item.count,
                            }),
                          ),
                          ...(row.failed
                            ? [
                                t('runs.errorLine', {
                                  port: t('runs.outcome.FAILED'),
                                  count: row.failed,
                                }),
                              ]
                            : []),
                        ].join(' · ')}
                      </span>
                    </>,
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="flow-runs-steps">
          <h3 id="flow-runs-steps" className="flow-runs-heading">
            {t('runs.stepsHeading')}
          </h3>
          <ul className="flow-runs-list">
            {visited.map((step) => (
              <li key={step.nodeId}>
                {goToButton(
                  step.nodeId,
                  <>
                    <span>{stepName(t, document, step.nodeId)}</span>
                    <span className="flows-muted">
                      {[
                        t('runs.stepRuns', { count: step.runs }),
                        ...Object.entries(step.ports)
                          .sort((a, b) => b[1] - a[1])
                          .map(([port, count]) =>
                            t('runs.errorLine', { port: portText(step.nodeId, port), count }),
                          ),
                      ].join(' · ')}
                    </span>
                  </>,
                )}
              </li>
            ))}
          </ul>
        </section>
      </>
    );
  };

  const listBody = () => (
    <>
      <Select
        label={t('runs.filter')}
        selectedKey={filter}
        onSelectionChange={(key) => setFilter(key as OutcomeFilter)}
        options={FILTERS.map((key) => ({
          id: key,
          label: key === ALL ? t('runs.filterAll') : t(`runs.outcome.${key}`),
        }))}
      />
      {list.status === 'loading' ? <p role="status">{t('runs.loading')}</p> : null}
      {list.status === 'error' ? failedBanner(() => loadList()) : null}
      {list.status === 'ready' && list.value.items.length === 0 ? (
        <div className="flow-runs-empty">
          <p className="flows-muted">{t('runs.noRuns')}</p>
          {filter !== ALL ? (
            <Button size="sm" variant="secondary" onPress={() => setFilter(ALL)}>
              {t('runs.showAll')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {list.status === 'ready' && list.value.items.length > 0 ? (
        <ul className="flow-runs-rows" ref={rowsList}>
          {list.value.items.map((run) => {
            const time = formatTime(run.startedAt, language);
            const where = stepName(t, document, run.nodeId);
            return (
              <li key={run.id}>
                <button
                  type="button"
                  id={`flow-run-${run.id}`}
                  className="flow-runs-row"
                  onClick={() => openRun(run.id)}
                >
                  <span className="flow-runs-row-top">
                    <span>{time}</span>
                    <Badge tone={TONE[run.outcome ?? 'IN_PROGRESS']}>
                      {outcomeLabel(run.outcome)}
                    </Badge>
                  </span>
                  <span className="flows-muted">
                    {run.outcome
                      ? t('runs.endedAt', { step: where })
                      : t('runs.waitingAt', { step: where })}{' '}
                    · {t('runs.versionOption', { version: run.version })}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {list.status === 'ready' && list.value.items.length > 0 ? (
        <p className="flows-muted" role="status">
          {list.more
            ? t('runs.loading')
            : t(list.value.nextCursor ? 'runs.shownMore' : 'runs.shown', {
                count: list.value.items.length,
              })}
        </p>
      ) : null}
      {list.status === 'ready' && list.value.nextCursor ? (
        <Button
          size="sm"
          variant="secondary"
          aria-disabled={list.more || undefined}
          onPress={() => {
            if (!list.more) loadList(list.value.nextCursor!);
          }}
        >
          {t('runs.more')}
        </Button>
      ) : null}
    </>
  );

  const runBody = (state: { id: string; run: Load<FlowRunDetail>; gone?: boolean }) => {
    const back = (
      <div ref={backButton}>
        <Button size="sm" variant="ghost" onPress={() => setPicked(null)}>
          <span aria-hidden="true">← </span>
          {t('runs.back')}
        </Button>
      </div>
    );
    if (state.run.status === 'loading')
      return (
        <>
          {back}
          <p role="status">{t('runs.loading')}</p>
        </>
      );
    if (state.run.status === 'error')
      return (
        <>
          {back}
          {state.gone ? (
            <p className="flows-muted">{t('runs.notFound')}</p>
          ) : (
            failedBanner(() => openRun(state.id))
          )}
        </>
      );
    const run = state.run.value;
    const time = formatTime(run.startedAt, language);
    const steps = run.trace;
    return (
      <>
        {back}
        <h3 className="flow-runs-heading">{t('runs.runTitle', { time })}</h3>
        <div>
          <Badge tone={TONE[run.outcome ?? 'IN_PROGRESS']}>{outcomeLabel(run.outcome)}</Badge>
        </div>
        <dl className="flows-facts">
          <dt>{t('runs.facts.started')}</dt>
          <dd>{time}</dd>
          <dt>{t('runs.facts.ended')}</dt>
          <dd>{run.endedAt ? formatTime(run.endedAt, language) : '—'}</dd>
          <dt>{t('runs.facts.version')}</dt>
          <dd>{run.version}</dd>
          <dt>{t('runs.facts.entry')}</dt>
          <dd>{entryName(run.entryId)}</dd>
          {run.failureReason ? (
            <>
              <dt>{t('runs.facts.reason')}</dt>
              <dd>{t(`runs.reason.${run.failureReason}`, { defaultValue: run.failureReason })}</dd>
            </>
          ) : null}
        </dl>
        {run.versionId !== shownVersion.id ? (
          <div className="flows-banner" role="status">
            <span>{t('runs.otherVersion', { version: run.version })}</span>
            {versions.some((version) => version.id === run.versionId) ? (
              <Button
                size="sm"
                variant="secondary"
                onPress={() => onOpenVersion(run.versionId, run.id)}
              >
                {t('runs.showVersion', { version: run.version })}
              </Button>
            ) : null}
          </div>
        ) : null}
        {run.valuesHidden ? <p className="flows-muted">{t('runs.valuesHidden')}</p> : null}
        <h4 className="flow-runs-heading">{t('runs.path', { count: steps.length + 1 })}</h4>
        {run.traceDropped > 0 ? <p className="flows-muted">{t('runs.dropped')}</p> : null}
        <ol className="flow-sim-path">
          <li>{goToButton(document.trigger.nodeId, <span>{t('node.TRIGGER')}</span>)}</li>
          {steps.map((entry, index) => {
            if (entry.flowId) {
              // #1372 6e a step of a subflow: its steps are not on this canvas, so one line stands for them all
              if (steps[index - 1]?.flowId === entry.flowId) return null;
              const name =
                run.subflows?.find((subflow) => subflow.id === entry.flowId)?.name ??
                t('sim.subflowUnnamed');
              return (
                <li key={index}>
                  <span className="flows-muted">{t('sim.subflowStep', { name })}</span>
                </li>
              );
            }
            const node = findNode(document, entry.nodeId);
            const port = node && entry.port ? portLabel(t, node, entry.port, language) : null;
            const note = eventText(t, entry);
            const value =
              entry.value === undefined
                ? null
                : entry.value === '[MASKED]'
                  ? t('runs.masked')
                  : String(entry.value);
            return (
              <li key={index}>
                {goToButton(
                  entry.nodeId,
                  <>
                    <span>{stepName(t, document, entry.nodeId)}</span>
                    {port ? <span className="flows-muted">→ {port}</span> : null}
                    {note && !port ? <span className="flows-muted">{note}</span> : null}
                    {value !== null ? (
                      <span className="flows-muted">{t('runs.answer', { value })}</span>
                    ) : null}
                  </>,
                )}
              </li>
            );
          })}
        </ol>
      </>
    );
  };

  return (
    <aside className="flow-panel flow-panel-right flow-runs" aria-labelledby="flow-runs-title">
      <div className="flow-sim-head">
        <h2 id="flow-runs-title">{t('runs.title')}</h2>
        <Button size="sm" variant="ghost" onPress={onClose}>
          {t('runs.close')}
        </Button>
      </div>
      <p className="flows-muted">{t('runs.intro')}</p>
      {controls}
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) => {
          setTab(key as typeof tab);
          setPicked(null);
        }}
        className="flow-panel-tabs"
      >
        <TabList aria-label={t('runs.title')}>
          <Tab id="summary">{t('runs.tab.summary')}</Tab>
          <Tab id="runs">{t('runs.tab.runs')}</Tab>
        </TabList>
        <TabPanel id="summary" className="flow-panel-body">
          {summaryBody()}
        </TabPanel>
        <TabPanel id="runs" className="flow-panel-body">
          {picked ? runBody(picked) : listBody()}
        </TabPanel>
      </Tabs>
    </aside>
  );
}
