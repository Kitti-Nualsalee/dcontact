/** AM3: which set each queue uses, whether Agents must choose a result, and the default when they need not */
import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Row,
  Select,
  Switch,
  Table,
  TableBody,
  TableHeader,
  toastQueue,
} from '@d-contact/ui-react';
import type { DispositionsApi, DispositionsList, QueueBindingView } from './api.js';
import { useText } from './common.js';
import {
  dispositionPath,
  dispositionsError,
  effectiveSet,
  needsReload,
  queueDraft,
  queueInput,
  queueProblem,
  sameQueueDraft,
  setChoices,
  withSet,
  type DispositionsError,
  type QueueDraft,
} from './model.js';

const TOAST_MS = 5000;
const DEFAULT_SET = '__default__';
const NO_DEFAULT = '__none__';

interface RowState {
  draft: QueueDraft;
  attempted: boolean;
  saving: boolean;
  failure?: DispositionsError;
}

export function QueuesTab({
  api,
  data,
  stale,
  onChanged,
}: {
  api: DispositionsApi;
  data: DispositionsList;
  stale: boolean;
  onChanged(): void;
}) {
  const { t, tx, language } = useText();
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const lastData = useRef(data);
  // a fresh list replaces the drafts: what was saved is what the API now says
  useEffect(() => {
    if (lastData.current !== data) {
      lastData.current = data;
      setRows({});
    }
  }, [data]);

  if (data.queues.length === 0)
    return (
      <div className="dp-empty">
        <p>
          <strong>{t('queues.empty')}</strong>
        </p>
        <p className="dp-muted">{t('queues.emptyAction')}</p>
      </div>
    );

  const stateOf = (binding: QueueBindingView): RowState =>
    rows[binding.queueId] ?? { draft: queueDraft(binding), attempted: false, saving: false };
  const patch = (binding: QueueBindingView, next: Partial<RowState>) =>
    setRows((current) => ({
      ...current,
      [binding.queueId]: { ...stateOf(binding), ...(current[binding.queueId] ?? {}), ...next },
    }));

  const save = (binding: QueueBindingView) => {
    const row = stateOf(binding);
    const problem = queueProblem(row.draft, data.sets, data.dispositions);
    if (problem) {
      patch(binding, { attempted: true, failure: undefined });
      window.requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(`[data-dp-queue-default="${binding.queueId}"] button`)
          ?.focus(),
      );
      return;
    }
    patch(binding, { saving: true, attempted: true, failure: undefined });
    api.saveQueue(binding, queueInput(row.draft)).then(
      () => {
        toastQueue.add(
          { title: t('queues.saved', { name: binding.queueName }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onChanged();
      },
      (error: unknown) => {
        const failure = dispositionsError(error);
        patch(binding, { saving: false, failure });
      },
    );
  };

  return (
    <>
      <div className="dp-toolbar">
        <p className="dp-muted">{data.canEdit ? t('queues.hint') : t('queues.hintReadOnly')}</p>
      </div>
      <div className="dp-scroll" data-stale={stale || undefined}>
        <Table aria-label={t('queues.list')}>
          <TableHeader>
            <Column isRowHeader>{t('queues.name')}</Column>
            <Column>{t('queues.set')}</Column>
            <Column>{t('queues.required')}</Column>
            <Column>{t('queues.default')}</Column>
            <Column>{t('queues.action')}</Column>
          </TableHeader>
          <TableBody>
            {data.queues.map((binding) => {
              const row = stateOf(binding);
              const { draft } = row;
              const set = effectiveSet(draft.setId, data.sets);
              const choices = setChoices(set, data.dispositions);
              const problem = row.attempted
                ? queueProblem(draft, data.sets, data.dispositions)
                : undefined;
              const dirty = !sameQueueDraft(draft, queueDraft(binding));
              const setName = binding.queueName;
              return (
                <Row key={binding.queueId} id={binding.queueId}>
                  <Cell>
                    <span className="dp-stack">
                      <span className="dp-name dp-strong">{binding.queueName}</span>
                      {binding.updatedAt === null ? (
                        <span className="dp-muted">{t('queues.neverSaved')}</span>
                      ) : null}
                    </span>
                  </Cell>
                  <Cell>
                    {data.canEdit ? (
                      <Select
                        aria-label={t('queues.setOf', { name: setName })}
                        data-dp-queue-set={binding.queueId}
                        options={[
                          {
                            id: DEFAULT_SET,
                            label: t('queues.defaultSet', {
                              name: data.sets.find((entry) => entry.isDefault)?.name ?? '',
                            }),
                          },
                          ...data.sets
                            .filter((entry) => !entry.isDefault)
                            .map((entry) => ({ id: entry.id, label: entry.name })),
                        ]}
                        selectedKey={draft.setId ?? DEFAULT_SET}
                        onSelectionChange={(key) =>
                          patch(binding, {
                            draft: withSet(
                              draft,
                              key === DEFAULT_SET ? null : String(key),
                              data.sets,
                              data.dispositions,
                            ),
                            failure: undefined,
                          })
                        }
                      />
                    ) : (
                      <span className="dp-wrap">
                        {draft.setId === null
                          ? t('queues.defaultSet', { name: set?.name ?? '' })
                          : (set?.name ?? '')}
                      </span>
                    )}
                  </Cell>
                  <Cell>
                    {data.canEdit ? (
                      <Switch
                        aria-label={t('queues.requiredOf', { name: setName })}
                        isSelected={draft.required}
                        onChange={(required) =>
                          patch(binding, { draft: { ...draft, required }, failure: undefined })
                        }
                      >
                        {t(draft.required ? 'queues.requiredYes' : 'queues.requiredNo')}
                      </Switch>
                    ) : (
                      <Badge tone={draft.required ? 'info' : 'neutral'}>
                        {t(draft.required ? 'queues.requiredYes' : 'queues.requiredNo')}
                      </Badge>
                    )}
                  </Cell>
                  <Cell>
                    {draft.required ? (
                      <span className="dp-muted">{t('queues.noDefaultNeeded')}</span>
                    ) : data.canEdit ? (
                      <span className="dp-stack">
                        <Select
                          aria-label={t('queues.defaultOf', { name: setName })}
                          data-dp-queue-default={binding.queueId}
                          placeholder={t('queues.defaultPlaceholder')}
                          isInvalid={!!problem}
                          options={[
                            { id: NO_DEFAULT, label: t('queues.defaultPlaceholder') },
                            ...choices.map((item) => ({
                              id: item.id,
                              label: dispositionPath(item, language),
                            })),
                          ]}
                          selectedKey={draft.defaultDispositionId ?? NO_DEFAULT}
                          onSelectionChange={(key) =>
                            patch(binding, {
                              draft: {
                                ...draft,
                                defaultDispositionId: key === NO_DEFAULT ? null : String(key),
                              },
                              failure: undefined,
                            })
                          }
                        />
                        {problem ? (
                          <span className="dp-error" role="alert">
                            {tx(`queues.problems.${problem}`)}
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="dp-wrap">
                        {(() => {
                          const chosen = data.dispositions.find(
                            (item) => item.id === draft.defaultDispositionId,
                          );
                          return chosen ? dispositionPath(chosen, language) : t('queues.noDefault');
                        })()}
                      </span>
                    )}
                  </Cell>
                  <Cell>
                    {data.canEdit ? (
                      <span className="dp-stack">
                        <Button
                          size="sm"
                          variant="primary"
                          isDisabled={!dirty || row.saving}
                          aria-label={t('queues.saveOf', { name: setName })}
                          onPress={() => save(binding)}
                        >
                          {row.saving ? t('saving') : t('save')}
                        </Button>
                        {row.failure ? (
                          <span className="dp-stack">
                            <span className="dp-error" role="alert">
                              {tx(`errors.${row.failure.key}`, { name: '' })}
                            </span>
                            {needsReload(row.failure.key) ? (
                              <Button size="sm" onPress={onChanged}>
                                {t('loadLatest')}
                              </Button>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </Cell>
                </Row>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
