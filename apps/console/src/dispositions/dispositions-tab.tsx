/** AM3: the list of contact results (grouped by category) and the dialog that adds or changes one */
import { useRef, useState } from 'react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  SearchField,
  Select,
  Switch,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import type { DispositionsApi, DispositionsList, DispositionView, QueueRef } from './api.js';
import {
  DiscardDialog,
  focusFirst,
  focusFirstInvalid,
  focusLater,
  QueueList,
  useText,
} from './common.js';
import {
  dispositionDraft,
  dispositionInput,
  dispositionName,
  dispositionProblems,
  dispositionsError,
  groupByCategory,
  hasDispositionProblems,
  needsReload,
  newDispositionDraft,
  OUTCOME_KINDS,
  sameDisposition,
  CATEGORY_MAX,
  NAME_MAX,
  type DispositionsError,
} from './model.js';

const TOAST_MS = 5000;

export function DispositionsTab({
  api,
  data,
  stale,
  onChanged,
  onOpenQueues,
}: {
  api: DispositionsApi;
  data: DispositionsList;
  stale: boolean;
  /** the list must be read again */
  onChanged(): void;
  /** shows the queues tab, where a queue's default is changed */
  onOpenQueues(): void;
}) {
  const { t, tx, language } = useText();
  const [editing, setEditing] = useState<{ item: DispositionView | null } | null>(null);
  const [toggling, setToggling] = useState<string>();
  const [conflict, setConflict] = useState<{ name: string; failure: DispositionsError }>();
  const [search, setSearch] = useState('');
  const opener = useRef<string>('');
  const alertRef = useRef<HTMLElement>(null);
  const full = data.dispositions.length >= data.limits.dispositions;
  const needle = search.trim().toLowerCase();
  const shown = needle
    ? data.dispositions.filter((item) =>
        [item.code, item.nameTh, item.nameEn, item.category ?? ''].some((text) =>
          text.toLowerCase().includes(needle),
        ),
      )
    : data.dispositions;
  const groups = groupByCategory(shown, language);

  const open = (item: DispositionView | null) => {
    opener.current = item ? `[data-dp-open="${item.id}"]` : '[data-dp-add="disposition"]';
    setEditing({ item });
  };
  const closeEditor = (changed: boolean) => {
    setEditing(null);
    if (changed) onChanged();
    focusFirst(opener.current, '[data-dp-add="disposition"]');
  };
  const toggle = (item: DispositionView) => {
    setToggling(item.id);
    setConflict(undefined);
    const name = dispositionName(item, language);
    api
      .saveDisposition(item, {
        nameTh: item.nameTh,
        nameEn: item.nameEn,
        category: item.category,
        outcomeKind: item.outcomeKind,
        enabled: !item.enabled,
      })
      .then(
        () => {
          toastQueue.add(
            {
              title: t(item.enabled ? 'items.disabled' : 'items.enabled', { name }),
              tone: 'success',
            },
            { timeout: TOAST_MS },
          );
          setToggling(undefined);
          onChanged();
          // the row stays, so the pressed button keeps the focus; this puts it back if it was lost
          focusFirst(`[data-dp-toggle="${item.id}"]`);
        },
        (error: unknown) => {
          setToggling(undefined);
          setConflict({ name, failure: dispositionsError(error) });
          if (needsReload(dispositionsError(error).key)) onChanged();
          focusLater(() => alertRef.current);
        },
      );
  };

  return (
    <>
      <div className="dp-toolbar">
        <p className="dp-muted">
          {full && data.canEdit
            ? t('items.limit', { limit: data.limits.dispositions })
            : t(data.canEdit ? 'items.hint' : 'items.hintReadOnly')}
        </p>
        {data.canEdit ? (
          <Button
            variant="primary"
            data-dp-add="disposition"
            isDisabled={full}
            onPress={() => open(null)}
          >
            {t('items.add')}
          </Button>
        ) : null}
      </div>

      {conflict ? (
        <section ref={alertRef} role="alert" tabIndex={-1} className="dp-alert dp-alert-block">
          <p>{tx(`errors.${conflict.failure.key}`, { name: conflict.name })}</p>
          {conflict.failure.queues?.length ? <QueueList queues={conflict.failure.queues} /> : null}
          {conflict.failure.sets?.length ? <QueueList queues={conflict.failure.sets} /> : null}
          {conflict.failure.key === 'DISPOSITION_IS_DEFAULT' ? (
            <Button size="sm" onPress={onOpenQueues}>
              {t('errors.goToQueues')}
            </Button>
          ) : null}
        </section>
      ) : null}

      {data.dispositions.length === 0 ? (
        <div className="dp-empty">
          <p>
            <strong>{t('items.empty')}</strong>
          </p>
          <p className="dp-muted">
            {data.canEdit ? t('items.emptyAction') : t('items.emptyReadOnly')}
          </p>
        </div>
      ) : (
        <>
          <SearchField
            className="dp-search"
            aria-label={t('items.search')}
            placeholder={t('items.searchPlaceholder')}
            value={search}
            onChange={setSearch}
          />
          <p className="dp-muted dp-count" role="status">
            {t('items.count', {
              shown: shown.length,
              total: data.dispositions.length,
              limit: data.limits.dispositions,
            })}
          </p>
          {shown.length === 0 ? (
            <p className="dp-muted">{t('items.noMatch')}</p>
          ) : (
            <div className="dp-scroll" data-stale={stale || undefined}>
              <Table aria-label={t('items.list')}>
                <TableHeader>
                  <Column isRowHeader>{t('items.name')}</Column>
                  <Column>{t('items.category')}</Column>
                  <Column>{t('items.code')}</Column>
                  <Column>{t('items.outcomeKind')}</Column>
                  <Column>{t('items.status')}</Column>
                  <Column>{t('items.action')}</Column>
                </TableHeader>
                <TableBody>
                  {groups.flatMap((group) =>
                    group.items.map((item) => {
                      const name = dispositionName(item, language);
                      const other = language === 'en' ? item.nameTh : item.nameEn;
                      return (
                        <Row key={item.id} id={item.id}>
                          <Cell>
                            <span className="dp-stack">
                              <span className="dp-name dp-strong">{name}</span>
                              {other.trim() && other !== name ? (
                                <span className="dp-muted dp-wrap">{other}</span>
                              ) : null}
                            </span>
                          </Cell>
                          <Cell>
                            {item.category ? (
                              <span className="dp-wrap">{item.category}</span>
                            ) : (
                              <span className="dp-muted">{t('items.noCategory')}</span>
                            )}
                          </Cell>
                          <Cell>
                            <code className="dp-code">{item.code}</code>
                          </Cell>
                          <Cell>
                            <Badge
                              tone={item.outcomeKind === 'CUSTOMER_ASSISTED' ? 'neutral' : 'info'}
                            >
                              {tx(`outcomeKind.${item.outcomeKind}`)}
                            </Badge>
                          </Cell>
                          <Cell>
                            <Badge tone={item.enabled ? 'success' : 'neutral'}>
                              {t(item.enabled ? 'items.statusEnabled' : 'items.statusDisabled')}
                            </Badge>
                          </Cell>
                          <Cell>
                            <span className="dp-row-actions">
                              <Button
                                size="sm"
                                data-dp-open={item.id}
                                aria-label={t(data.canEdit ? 'items.editItem' : 'items.viewItem', {
                                  name,
                                })}
                                onPress={() => open(item)}
                              >
                                {data.canEdit ? t('edit') : t('view')}
                              </Button>
                              {data.canEdit ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  data-dp-toggle={item.id}
                                  isPending={toggling === item.id}
                                  aria-label={t(
                                    item.enabled ? 'items.disableItem' : 'items.enableItem',
                                    {
                                      name,
                                    },
                                  )}
                                  onPress={() => toggle(item)}
                                >
                                  {t(item.enabled ? 'items.disable' : 'items.enable')}
                                </Button>
                              ) : null}
                            </span>
                          </Cell>
                        </Row>
                      );
                    }),
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}
      <p className="dp-muted dp-foot">{t('items.noDelete')}</p>

      {editing ? (
        <DispositionDialog
          key={editing.item?.id ?? 'new'}
          api={api}
          data={data}
          item={editing.item}
          onClose={closeEditor}
        />
      ) : null}
    </>
  );
}

function DispositionDialog({
  api,
  data,
  item,
  onClose,
}: {
  api: DispositionsApi;
  data: DispositionsList;
  item: DispositionView | null;
  onClose(changed: boolean): void;
}) {
  const { t, tx, language } = useText();
  const formRef = useRef<HTMLDivElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const canEdit = data.canEdit;
  const [baseline] = useState(() => (item ? dispositionDraft(item) : newDispositionDraft()));
  const [draft, setDraft] = useState(baseline);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<DispositionsError>();
  const problems = dispositionProblems(draft, !item);
  const dirty = canEdit && !sameDisposition(draft, baseline);
  const categories = [
    ...new Set(data.dispositions.flatMap((entry) => (entry.category ? [entry.category] : []))),
  ];

  const change = (patch: Partial<typeof draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setFailure(undefined);
  };
  const landOnProblem = () =>
    focusLater(() => (focusFirstInvalid(formRef.current) ? null : alertRef.current));
  const save = () => {
    setAttempted(true);
    setFailure(undefined);
    if (hasDispositionProblems(problems)) return landOnProblem();
    setSaving(true);
    const input = dispositionInput(draft);
    const name = language === 'en' ? input.nameEn : input.nameTh;
    (item
      ? api.saveDisposition(item, { ...input, enabled: draft.enabled })
      : api.createDisposition({ ...input, code: draft.code.trim() })
    ).then(
      () => {
        toastQueue.add(
          { title: t('items.saved', { name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(true);
      },
      (error: unknown) => {
        setSaving(false);
        setFailure(dispositionsError(error));
        landOnProblem();
      },
    );
  };

  const problemText = (key: string | undefined) => (key ? tx(`items.problems.${key}`) : undefined);
  const codeError =
    attempted && problems.code
      ? problemText(problems.code)
      : failure?.key === 'CODE_TAKEN'
        ? t('errors.CODE_TAKEN')
        : undefined;
  const stale = failure ? needsReload(failure.key) : false;
  const message =
    attempted && hasDispositionProblems(problems)
      ? t('fixFirst')
      : failure && failure.key !== 'CODE_TAKEN'
        ? tx(`errors.${failure.key}`, { name: item ? dispositionName(item, language) : '' })
        : undefined;

  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => {
        if (isOpen) return;
        if (dirty) setConfirming(true);
        else onClose(false);
      }}
      title={
        !item
          ? t('items.addTitle')
          : canEdit
            ? t('items.editTitle', { name: dispositionName(item, language) })
            : dispositionName(item, language)
      }
      footer={(close) => (
        <>
          <Button variant="ghost" onPress={close}>
            {canEdit ? t('cancel') : t('close')}
          </Button>
          {canEdit && !stale ? (
            <Button variant="primary" isDisabled={saving} onPress={save}>
              {saving ? t('saving') : t('save')}
            </Button>
          ) : null}
          {canEdit && stale ? (
            <Button
              variant="primary"
              onPress={() => {
                onClose(true);
              }}
            >
              {t('loadLatest')}
            </Button>
          ) : null}
        </>
      )}
    >
      <div ref={formRef} className="dp-form">
        {confirming ? (
          <DiscardDialog onKeep={() => setConfirming(false)} onDiscard={() => onClose(false)} />
        ) : null}
        {!canEdit ? <p className="dp-note">{t('readOnly')}</p> : null}
        <TextField
          label={t('items.codeLabel')}
          description={canEdit ? (item ? t('items.codeLocked') : t('items.codeHint')) : undefined}
          value={draft.code}
          isReadOnly={!!item || !canEdit}
          isRequired={!item}
          maxLength={64}
          isInvalid={!!codeError}
          errorMessage={codeError}
          onChange={(code) => change({ code: code.toUpperCase() })}
        />
        <div className="dp-form-pair">
          <TextField
            label={t('items.nameThLabel')}
            value={draft.nameTh}
            maxLength={NAME_MAX}
            isReadOnly={!canEdit}
            isRequired
            isInvalid={attempted && !!problems.nameTh}
            errorMessage={attempted ? problemText(problems.nameTh) : undefined}
            onChange={(nameTh) => change({ nameTh })}
          />
          <TextField
            label={t('items.nameEnLabel')}
            value={draft.nameEn}
            maxLength={NAME_MAX}
            isReadOnly={!canEdit}
            isRequired
            isInvalid={attempted && !!problems.nameEn}
            errorMessage={attempted ? problemText(problems.nameEn) : undefined}
            onChange={(nameEn) => change({ nameEn })}
          />
        </div>
        <TextField
          label={t('items.categoryLabel')}
          description={
            !canEdit
              ? undefined
              : categories.length
                ? t('items.categoryHintExisting', { list: categories.join(', ') })
                : t('items.categoryHint')
          }
          value={draft.category}
          maxLength={CATEGORY_MAX}
          isReadOnly={!canEdit}
          isInvalid={attempted && !!problems.category}
          errorMessage={attempted ? problemText(problems.category) : undefined}
          onChange={(category) => change({ category })}
        />
        {canEdit ? (
          <Select
            label={t('items.outcomeKindLabel')}
            description={t('items.outcomeKindHint')}
            options={OUTCOME_KINDS.map((kind) => ({ id: kind, label: tx(`outcomeKind.${kind}`) }))}
            selectedKey={draft.outcomeKind}
            onSelectionChange={(key) =>
              change({
                outcomeKind:
                  key === 'FOLLOW_UP_REQUIRED' ? 'FOLLOW_UP_REQUIRED' : 'CUSTOMER_ASSISTED',
              })
            }
          />
        ) : (
          <TextField
            label={t('items.outcomeKindLabel')}
            value={tx(`outcomeKind.${draft.outcomeKind}`)}
            isReadOnly
          />
        )}
        {item ? (
          <div className="dp-switch-row">
            <Switch
              isSelected={draft.enabled}
              isDisabled={!canEdit}
              onChange={(enabled) => change({ enabled })}
            >
              {t('items.enabledLabel')}
            </Switch>
            {canEdit ? <p className="dp-muted">{t('items.enabledHint')}</p> : null}
          </div>
        ) : null}
        {message ? (
          <p ref={alertRef} role="alert" tabIndex={-1} className="dp-error">
            {message}
          </p>
        ) : null}
        {failure?.queues?.length ? <QueueList queues={failure.queues as QueueRef[]} /> : null}
        {failure?.sets?.length ? <QueueList queues={failure.sets} /> : null}
      </div>
    </Dialog>
  );
}
