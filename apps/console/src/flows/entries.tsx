/**
 * #1201: Entry points — which flow each Web Chat widget, LINE channel and phone number runs before queueing.
 * Binding is confirmed first, sends the row's revision, and a conflict shows on the row with a reload.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  Select,
  Table,
  TableBody,
  TableHeader,
  toastQueue,
} from '@d-contact/ui-react';
import { entryFamily, type FlowApi, type FlowEntry, type FlowSummary } from './api.js';
import { flowsHref } from './flows-page.js';
import { ENTRY_CHIP, errorText } from './labels.js';

type State =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; canEdit: boolean; entries: FlowEntry[]; flows: FlowSummary[] | null };

const NO_FLOW = '__none__';
const entryKey = (entry: Pick<FlowEntry, 'kind' | 'id'>) => `${entry.kind}:${entry.id}`;

export function EntriesPage({
  api,
  onOpenFlow,
}: {
  api: FlowApi;
  onOpenFlow: (flowId: string) => void;
}) {
  const { t } = useTranslation('flows');
  const [state, setState] = useState<State>({ status: 'loading' });
  const [pending, setPending] = useState<{ entry: FlowEntry; flowId: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [rowErrors, setRowErrors] = useState<Record<string, { text: string; conflict: boolean }>>(
    {},
  );

  const load = useCallback(() => {
    setState({ status: 'loading' });
    Promise.all([api.options(), api.list().catch(() => null)]).then(
      ([options, list]) =>
        setState({
          status: 'ready',
          canEdit: list?.canEdit ?? false,
          entries: options.entries,
          flows: list?.flows ?? null,
        }),
      () => setState({ status: 'error' }),
    );
  }, [api]);
  useEffect(load, [load]);
  // the confirm button is disabled while it saves, which loses focus: go back to the choice it was about
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    if (!settled) return;
    const frame = requestAnimationFrame(() => {
      window.document.querySelector<HTMLElement>(`[data-entry="${settled}"] button`)?.focus();
      setSettled(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [settled]);

  if (state.status === 'loading')
    return (
      <section className="flows-list" aria-busy="true">
        <EntriesHead />
        <div className="flows-skeleton">
          {Array.from({ length: 4 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      </section>
    );
  if (state.status === 'error')
    return (
      <section className="flows-list">
        <EntriesHead />
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('entries.loadFailed')}</span>
          <Button size="sm" onPress={load}>
            {t('error.retry')}
          </Button>
        </div>
      </section>
    );

  const flows = state.flows ?? [];
  const flowName = (flowId: string | null) =>
    flowId === null
      ? t('entries.noFlow')
      : (flows.find((flow) => flow.id === flowId)?.name ?? t('entries.unknownFlow'));
  // a channel with no published flow of its family has nothing to choose yet
  const waiting = (['CHAT', 'VOICE'] as const).filter(
    (family) =>
      state.entries.some((entry) => entryFamily(entry.kind) === family) &&
      !flows.some(
        (flow) =>
          flow.family === family && flow.kind !== 'SUBFLOW' && flow.publishedVersion !== null,
      ),
  );

  const confirm = () => {
    if (!pending) return;
    const { entry, flowId } = pending;
    setBusy(true);
    api.bindEntry(entry.kind, entry.id, { flowId, expectedRevision: entry.revision }).then(
      (updated) => {
        setBusy(false);
        setPending(null);
        setSettled(entryKey(entry));
        setRowErrors(({ [entryKey(entry)]: _, ...rest }) => rest);
        setState((current) =>
          current.status === 'ready'
            ? {
                ...current,
                entries: current.entries.map((row) =>
                  entryKey(row) === entryKey(entry) ? updated : row,
                ),
              }
            : current,
        );
        toastQueue.add(
          { title: t('entries.done', { entry: entry.name }), tone: 'success' },
          { timeout: 4000 },
        );
      },
      (error: { code?: string }) => {
        setBusy(false);
        setPending(null);
        setSettled(entryKey(entry));
        setRowErrors((current) => ({
          ...current,
          [entryKey(entry)]: {
            text: error.code === 'REVISION_CONFLICT' ? t('entries.conflict') : errorText(t, error),
            conflict: error.code === 'REVISION_CONFLICT',
          },
        }));
      },
    );
  };

  return (
    <section className="flows-list">
      <EntriesHead />
      {!state.canEdit ? (
        <p className="flows-banner" role="note">
          {t('entries.readOnly')}
        </p>
      ) : null}
      {state.canEdit && state.flows !== null
        ? waiting.map((family) => (
            <p key={family} className="flows-banner" role="note">
              {t(`entries.noFlows.${family}`)}
            </p>
          ))
        : null}
      {state.flows === null ? (
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('list.loadFailed')}</span>
          <Button size="sm" onPress={load}>
            {t('error.retry')}
          </Button>
        </div>
      ) : null}
      {state.entries.length === 0 ? (
        <div className="flows-empty">
          <p>{t('entries.empty')}</p>
        </div>
      ) : (
        <Table aria-label={t('entries.title')} className="flows-table">
          <TableHeader>
            <Column>{t('entries.col.kind')}</Column>
            <Column isRowHeader>{t('entries.col.name')}</Column>
            <Column>{t('entries.col.state')}</Column>
            <Column>{t('entries.col.flow')}</Column>
            <Column>{t('entries.col.version')}</Column>
          </TableHeader>
          <TableBody>
            {state.entries.map((entry) => {
              const bound = flows.find((flow) => flow.id === entry.flowId);
              const rowError = rowErrors[entryKey(entry)];
              return (
                <Row key={entryKey(entry)} id={entryKey(entry)}>
                  <Cell>
                    <span className={`flows-chip ${ENTRY_CHIP[entry.kind]}`}>
                      {t(`entryKind.${entry.kind}`)}
                    </span>
                  </Cell>
                  <Cell>
                    <span
                      className={
                        entry.kind === 'VOICE_DESTINATION' ? 'flows-number' : 'flows-name-text'
                      }
                    >
                      {entry.name}
                    </span>
                  </Cell>
                  <Cell>
                    <Badge tone={entry.enabled ? 'success' : 'neutral'}>
                      {entry.enabled ? t('entries.enabled') : t('entries.disabled')}
                    </Badge>
                    {!entry.enabled && entry.flowId ? (
                      <span className="flows-description">
                        {t(`entries.disabledNote.${entryFamily(entry.kind)}`)}
                      </span>
                    ) : null}
                  </Cell>
                  <Cell>
                    {state.canEdit && state.flows !== null ? (
                      <div data-entry={entryKey(entry)}>
                        <Select
                          aria-label={t('entries.flowLabel', { entry: entry.name })}
                          selectedKey={entry.flowId ?? NO_FLOW}
                          onSelectionChange={(key) => {
                            const flowId = key === NO_FLOW ? null : String(key);
                            if (flowId !== entry.flowId) setPending({ entry, flowId });
                          }}
                          options={[
                            { id: NO_FLOW, label: t('entries.noFlow') },
                            ...flows
                              .filter(
                                (flow) =>
                                  flow.family === entryFamily(entry.kind) &&
                                  flow.kind !== 'SUBFLOW',
                              )
                              .map((flow) => ({
                                id: flow.id,
                                label:
                                  flow.publishedVersion === null
                                    ? t('entries.notPublished', { name: flow.name })
                                    : flow.name,
                                isDisabled: flow.publishedVersion === null,
                              })),
                          ]}
                        />
                      </div>
                    ) : (
                      <span>{flowName(entry.flowId)}</span>
                    )}
                    {rowError ? (
                      <span className="flows-row-error" role="alert">
                        {rowError.text}
                        {rowError.conflict ? (
                          <Button size="sm" variant="ghost" onPress={load}>
                            {t('entries.reload')}
                          </Button>
                        ) : null}
                      </span>
                    ) : null}
                  </Cell>
                  <Cell>
                    {bound && bound.publishedVersion !== null ? (
                      <a
                        href={flowsHref({ section: 'flows', flowId: bound.id })}
                        aria-label={t('entries.versionLink', {
                          name: bound.name,
                          version: bound.publishedVersion,
                        })}
                        onClick={(event) => {
                          event.preventDefault();
                          onOpenFlow(bound.id);
                        }}
                      >
                        {t('entries.versionShort', { version: bound.publishedVersion })}
                      </a>
                    ) : (
                      <span className="flows-muted">—</span>
                    )}
                  </Cell>
                </Row>
              );
            })}
          </TableBody>
        </Table>
      )}
      {pending ? (
        <Dialog
          isOpen
          role="alertdialog"
          onOpenChange={(open) => (!open && !busy ? setPending(null) : undefined)}
          title={t('entries.confirmTitle', { entry: pending.entry.name })}
          describedBy="flows-entry-confirm"
          footer={() => (
            <>
              <Button onPress={() => setPending(null)} isDisabled={busy}>
                {t('entries.cancel')}
              </Button>
              <Button variant="primary" onPress={confirm} isDisabled={busy}>
                {t('entries.confirmSubmit')}
              </Button>
            </>
          )}
        >
          <p id="flows-entry-confirm">
            {t(`entries.confirm.${entryFamily(pending.entry.kind)}`, {
              from: flowName(pending.entry.flowId),
              to: flowName(pending.flowId),
            })}
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}

function EntriesHead() {
  const { t } = useTranslation('flows');
  return (
    <header className="flows-head">
      <div>
        <h1 id="flows-page-title" tabIndex={-1}>
          {t('entries.title')}
        </h1>
        <p>{t('entries.subtitle')}</p>
      </div>
    </header>
  );
}
