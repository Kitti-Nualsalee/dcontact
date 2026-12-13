/** AM3: the sets Agents choose from — list, ordered editor, make default and delete */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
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
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import type {
  DispositionSetView,
  DispositionsApi,
  DispositionsList,
  DispositionView,
} from './api.js';
import {
  DiscardDialog,
  focusFirst,
  focusFirstInvalid,
  focusLater,
  focusWhenPresent,
  QueueList,
  useText,
  useUnsavedGuard,
} from './common.js';
import {
  availableToAdd,
  dispositionName,
  dispositionPath,
  dispositionsError,
  moveItem,
  NAME_MAX,
  needsReload,
  removeItem,
  sameItems,
  setErrorKey,
  setProblems,
  type DispositionsError,
} from './model.js';

const TOAST_MS = 5000;
const NONE = '__none__';

export function SetsTab({
  api,
  data,
  stale,
  onChanged,
  onOpenQueues,
}: {
  api: DispositionsApi;
  data: DispositionsList;
  stale: boolean;
  onChanged(): void;
  /** shows the queues tab, where a queue's default is changed */
  onOpenQueues(): void;
}) {
  const { t, tx } = useText();
  const [editing, setEditing] = useState<{ set: DispositionSetView | null } | null>(null);
  const [removing, setRemoving] = useState<DispositionSetView | null>(null);
  const [busy, setBusy] = useState<string>();
  const [conflict, setConflict] = useState<DispositionsError>();
  const opener = useRef('');
  const alertRef = useRef<HTMLElement>(null);
  const full = data.sets.length >= data.limits.sets;

  const open = (set: DispositionSetView | null) => {
    opener.current = set ? `[data-dp-open-set="${set.id}"]` : '[data-dp-add="set"]';
    setConflict(undefined);
    setEditing({ set });
  };
  /** `savedId` = the set that was just created: its row is where the focus goes once it is listed */
  const closeEditor = (changed: boolean, savedId?: string) => {
    setEditing(null);
    if (changed) onChanged();
    if (savedId) focusWhenPresent(`[data-dp-open-set="${savedId}"]`, '[data-dp-add="set"]');
    else focusFirst(opener.current, '[data-dp-add="set"]');
  };
  const makeDefault = (set: DispositionSetView) => {
    setBusy(set.id);
    setConflict(undefined);
    api.makeDefault(set).then(
      () => {
        toastQueue.add(
          { title: t('sets.nowDefault', { name: set.name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        setBusy(undefined);
        onChanged();
        // the make-default button goes away with the row's new state: continue on the row's edit button
        focusFirst(`[data-dp-open-set="${set.id}"]`);
      },
      (error: unknown) => {
        const failure = dispositionsError(error);
        setBusy(undefined);
        setConflict(failure);
        if (needsReload(failure.key)) onChanged();
        focusLater(() => alertRef.current);
      },
    );
  };

  if (editing)
    return (
      <SetEditor
        key={editing.set?.id ?? 'new'}
        api={api}
        data={data}
        set={editing.set}
        onClose={closeEditor}
        onDelete={(set) => setRemoving(set)}
        removeDialog={
          removing ? (
            <RemoveSetDialog
              api={api}
              set={removing}
              onClose={(removed) => {
                setRemoving(null);
                if (removed) {
                  opener.current = '';
                  closeEditor(true);
                }
              }}
              onStale={onChanged}
            />
          ) : null
        }
      />
    );

  return (
    <>
      <div className="dp-toolbar">
        <p className="dp-muted">
          {full && data.canEdit ? t('sets.limit', { limit: data.limits.sets }) : t('sets.hint')}
        </p>
        {data.canEdit ? (
          <Button variant="primary" data-dp-add="set" isDisabled={full} onPress={() => open(null)}>
            {t('sets.add')}
          </Button>
        ) : null}
      </div>
      {conflict ? (
        <section ref={alertRef} role="alert" tabIndex={-1} className="dp-alert dp-alert-block">
          <p>{tx(`errors.${setErrorKey(conflict.key)}`)}</p>
          {conflict.queues?.length ? <QueueList queues={conflict.queues} /> : null}
          {conflict.key === 'DISPOSITION_IS_DEFAULT' ? (
            <Button size="sm" onPress={onOpenQueues}>
              {t('errors.goToQueues')}
            </Button>
          ) : null}
        </section>
      ) : null}
      {data.sets.length === 0 ? (
        <div className="dp-empty">
          <p>
            <strong>{t('sets.empty')}</strong>
          </p>
          <p className="dp-muted">
            {data.canEdit ? t('sets.emptyAction') : t('sets.emptyReadOnly')}
          </p>
        </div>
      ) : (
        <div className="dp-scroll" data-stale={stale || undefined}>
          <Table aria-label={t('sets.list')}>
            <TableHeader>
              <Column isRowHeader>{t('sets.name')}</Column>
              <Column>{t('sets.itemCount')}</Column>
              <Column>{t('sets.usedBy')}</Column>
              <Column>{t('sets.action')}</Column>
            </TableHeader>
            <TableBody>
              {data.sets.map((set) => (
                <Row key={set.id} id={set.id}>
                  <Cell>
                    <span className="dp-name dp-strong">{set.name}</span>{' '}
                    {set.isDefault ? <Badge tone="info">{t('sets.defaultBadge')}</Badge> : null}
                  </Cell>
                  <Cell>{t('sets.count', { count: set.items.length })}</Cell>
                  <Cell>
                    <span className="dp-stack">
                      {set.queues.length ? (
                        <span className="dp-wrap">
                          {set.queues.map((queue) => queue.name).join(', ')}
                        </span>
                      ) : null}
                      {set.isDefault || !set.queues.length ? (
                        <span className="dp-muted">
                          {t(
                            set.isDefault
                              ? set.queues.length
                                ? 'sets.serveUnbound'
                                : 'sets.serveAll'
                              : 'sets.notBound',
                          )}
                        </span>
                      ) : null}
                    </span>
                  </Cell>
                  <Cell>
                    <span className="dp-row-actions">
                      <Button
                        size="sm"
                        data-dp-open-set={set.id}
                        aria-label={t(data.canEdit ? 'sets.editItem' : 'sets.viewItem', {
                          name: set.name,
                        })}
                        onPress={() => open(set)}
                      >
                        {data.canEdit ? t('edit') : t('view')}
                      </Button>
                      {data.canEdit && !set.isDefault ? (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            isPending={busy === set.id}
                            aria-label={t('sets.makeDefaultItem', { name: set.name })}
                            onPress={() => makeDefault(set)}
                          >
                            {t('sets.makeDefault')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            data-dp-delete-set={set.id}
                            aria-label={t('sets.deleteItem', { name: set.name })}
                            onPress={() => {
                              opener.current = `[data-dp-delete-set="${set.id}"]`;
                              setRemoving(set);
                            }}
                          >
                            {t('delete')}
                          </Button>
                        </>
                      ) : null}
                    </span>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {removing ? (
        <RemoveSetDialog
          api={api}
          set={removing}
          onClose={(removed) => {
            setRemoving(null);
            // the row of a deleted set is gone: continue on the add button
            if (removed) {
              opener.current = '';
              onChanged();
            }
            focusFirst(opener.current, '[data-dp-add="set"]');
          }}
          onStale={onChanged}
        />
      ) : null}
    </>
  );
}

function SetEditor({
  api,
  data,
  set,
  onClose,
  onDelete,
  removeDialog,
}: {
  api: DispositionsApi;
  data: DispositionsList;
  /** `null` = a new set */
  set: DispositionSetView | null;
  /** `savedId` = the set a save has just created */
  onClose(changed: boolean, savedId?: string): void;
  onDelete(set: DispositionSetView): void;
  removeDialog: ReactNode;
}) {
  const { t, tx, language } = useText();
  const headingId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const [baseline] = useState(() => ({ name: set?.name ?? '', items: set?.items ?? [] }));
  const [name, setName] = useState(baseline.name);
  const [items, setItems] = useState<string[]>(baseline.items);
  const [picked, setPicked] = useState<string>(NONE);
  const [attempted, setAttempted] = useState(false);
  const [failed, setFailed] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<DispositionsError>();
  const [leaving, setLeaving] = useState(false);
  const canEdit = data.canEdit;
  const byId = new Map(data.dispositions.map((item) => [item.id, item]));
  const problems = setProblems(name, items, data.limits.itemsPerSet);
  const dirty = canEdit && (name !== baseline.name || !sameItems(items, baseline.items));
  useUnsavedGuard(dirty);
  useEffect(() => headingRef.current?.focus(), []);
  useEffect(() => {
    if (failed === 0) return;
    // an invalid field or select takes the focus; otherwise the message, or the list when it is the list that is wrong
    if (focusFirstInvalid(rootRef.current)) return;
    if (failure?.key === 'SET_WOULD_BE_EMPTY') focusAddOrList();
    else alertRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failed]);

  const choices = availableToAdd(data.dispositions, items);
  const full = items.length >= data.limits.itemsPerSet;
  const itemLabel = (item: DispositionView) => dispositionPath(item, language);

  const change = (next: { name?: string; items?: string[] }) => {
    if (next.name !== undefined) setName(next.name);
    if (next.items !== undefined) setItems(next.items);
    setFailure(undefined);
  };
  /** the control that adds a disposition, or the list heading when that control is switched off */
  const focusAddOrList = () => {
    const select = document.getElementById('dp-add-select');
    const usable =
      select && !select.hasAttribute('disabled') && select.getAttribute('aria-disabled') !== 'true';
    (usable ? select : document.getElementById(`${headingId}-items`))?.focus();
  };
  const leave = () => {
    if (dirty) setLeaving(true);
    else onClose(false);
  };
  const add = () => {
    if (picked === NONE) return;
    change({ items: [...items, picked] });
    setPicked(NONE);
    window.requestAnimationFrame(focusAddOrList);
  };
  const save = () => {
    setAttempted(true);
    setFailure(undefined);
    if (Object.keys(problems).length) return setFailed((count) => count + 1);
    setSaving(true);
    const input = { name: name.trim(), items };
    (set ? api.saveSet(set, input) : api.createSet(input)).then(
      (saved) => {
        toastQueue.add(
          { title: t('sets.saved', { name: input.name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(true, set ? undefined : saved?.id);
      },
      (error: unknown) => {
        setSaving(false);
        setFailure(dispositionsError(error));
        setFailed((count) => count + 1);
      },
    );
  };

  const nameError =
    attempted && problems.name
      ? tx(`sets.problems.${problems.name}`)
      : failure?.key === 'NAME_TAKEN'
        ? t('errors.NAME_TAKEN')
        : undefined;
  const itemsError =
    failure?.key === 'SET_WOULD_BE_EMPTY'
      ? t('sets.problems.noEnabled')
      : attempted && problems.items
        ? tx(`sets.problems.${problems.items}`)
        : undefined;
  const stale = failure ? needsReload(failure.key) : false;
  const message =
    attempted && Object.keys(problems).length
      ? t('fixFirst')
      : failure && failure.key !== 'NAME_TAKEN' && failure.key !== 'SET_WOULD_BE_EMPTY'
        ? tx(`errors.${setErrorKey(failure.key)}`)
        : undefined;
  const disabledCount = items.filter((id) => byId.get(id)?.enabled === false).length;

  return (
    <section ref={rootRef} className="dp-editor" aria-labelledby={headingId}>
      <div className="dp-editor-head">
        <Button variant="ghost" size="sm" onPress={leave}>
          <span aria-hidden="true">←</span> {t('back')}
        </Button>
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>
          {!set ? t('sets.addTitle') : canEdit ? t('sets.editTitle', { name: set.name }) : set.name}
        </h2>
      </div>
      {!canEdit ? <p className="dp-note">{t('readOnly')}</p> : null}

      <section className="dp-card" aria-label={t('sets.general')}>
        <TextField
          label={t('sets.nameLabel')}
          description={canEdit ? t('sets.nameHint') : undefined}
          value={name}
          maxLength={NAME_MAX}
          isReadOnly={!canEdit}
          isRequired
          isInvalid={!!nameError}
          errorMessage={nameError}
          onChange={(value) => change({ name: value })}
        />
        {set ? (
          <div className="dp-stack">
            {set.isDefault ? <Badge tone="info">{t('sets.defaultBadge')}</Badge> : null}
            <p className="dp-muted">
              {set.queues.length
                ? t('sets.usedByList', { list: set.queues.map((queue) => queue.name).join(', ') })
                : t(set.isDefault ? 'sets.serveAll' : 'sets.notBound')}
              {set.isDefault && set.queues.length ? ` ${t('sets.serveUnbound')}` : ''}
            </p>
          </div>
        ) : null}
      </section>

      <section className="dp-card" aria-labelledby={`${headingId}-items`}>
        <h3 id={`${headingId}-items`} tabIndex={-1}>
          {t('sets.itemsTitle')}
        </h3>
        {canEdit ? <p className="dp-muted">{t('sets.itemsHint')}</p> : null}
        {disabledCount > 0 ? <p className="dp-muted">{t('sets.disabledNote')}</p> : null}
        {items.length === 0 ? (
          <p className="dp-muted">{t('sets.itemsEmpty')}</p>
        ) : (
          <ol className="dp-items" aria-label={t('sets.itemsTitle')}>
            {items.map((id, index) => {
              const item = byId.get(id);
              const label = item ? itemLabel(item) : id;
              return (
                <li key={id} className="dp-item">
                  <span className="dp-item-pos" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="dp-item-name dp-wrap">{label}</span>
                  {item && !item.enabled ? (
                    <Badge tone="neutral">{t('sets.itemDisabled')}</Badge>
                  ) : null}
                  {canEdit ? (
                    <span className="dp-row-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={index === 0}
                        aria-label={t('sets.moveUp', { name: label })}
                        data-dp-up={id}
                        onPress={() => {
                          change({ items: moveItem(items, index, -1) });
                          focusLater(() =>
                            document.querySelector<HTMLElement>(
                              index - 1 === 0 ? `[data-dp-down="${id}"]` : `[data-dp-up="${id}"]`,
                            ),
                          );
                        }}
                      >
                        {t('sets.up')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={index === items.length - 1}
                        aria-label={t('sets.moveDown', { name: label })}
                        data-dp-down={id}
                        onPress={() => {
                          change({ items: moveItem(items, index, 1) });
                          focusLater(() =>
                            document.querySelector<HTMLElement>(
                              index + 1 === items.length - 1
                                ? `[data-dp-up="${id}"]`
                                : `[data-dp-down="${id}"]`,
                            ),
                          );
                        }}
                      >
                        {t('sets.down')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('sets.removeItem', { name: label })}
                        onPress={() => {
                          change({ items: removeItem(items, index) });
                          window.requestAnimationFrame(focusAddOrList);
                        }}
                      >
                        {t('sets.remove')}
                      </Button>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
        {canEdit ? (
          <div className="dp-add-row">
            <Select
              id="dp-add-select"
              label={t('sets.addItemLabel')}
              placeholder={t('sets.addItemPlaceholder')}
              isDisabled={full || choices.length === 0}
              isInvalid={!!itemsError}
              errorMessage={itemsError}
              options={[
                { id: NONE, label: t('sets.addItemPlaceholder') },
                ...choices.map((item) => ({ id: item.id, label: itemLabel(item) })),
              ]}
              selectedKey={picked}
              onSelectionChange={(key) => setPicked(String(key))}
            />
            <Button isDisabled={picked === NONE || full} onPress={add}>
              {t('sets.addItem')}
            </Button>
          </div>
        ) : null}
        {canEdit && full ? (
          <p className="dp-muted">{t('sets.itemLimit', { limit: data.limits.itemsPerSet })}</p>
        ) : null}
        {canEdit && choices.length === 0 && !full ? (
          <p className="dp-muted">{t('sets.noneToAdd')}</p>
        ) : null}
      </section>

      <p ref={alertRef} role="alert" tabIndex={-1} className="dp-error">
        {message}
      </p>
      {failure?.queues?.length ? <QueueList queues={failure.queues} /> : null}
      {canEdit ? (
        <div className="dp-actions">
          {stale ? (
            <Button variant="primary" onPress={() => onClose(true)}>
              {t('loadLatest')}
            </Button>
          ) : (
            <Button variant="primary" isDisabled={saving} onPress={save}>
              {saving ? t('saving') : t('save')}
            </Button>
          )}
          <Button variant="ghost" onPress={leave}>
            {t('cancel')}
          </Button>
        </div>
      ) : null}
      {canEdit && set && !set.isDefault ? (
        <div className="dp-danger">
          <Button variant="danger" onPress={() => onDelete(set)}>
            {t('sets.deleteThis')}
          </Button>
        </div>
      ) : null}
      {leaving ? (
        <DiscardDialog onKeep={() => setLeaving(false)} onDiscard={() => onClose(false)} />
      ) : null}
      {removeDialog}
    </section>
  );
}

/** confirms a delete by name; a set that queues still use is explained instead of offered */
function RemoveSetDialog({
  api,
  set,
  onClose,
  onStale,
}: {
  api: DispositionsApi;
  set: DispositionSetView;
  onClose(removed: boolean): void;
  onStale(): void;
}) {
  const { t, tx } = useText();
  const bodyId = useId();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<DispositionsError>();
  const blocked = set.queues.length > 0 || failure?.key === 'SET_IN_USE';
  const queues = failure?.queues ?? set.queues;
  const final =
    blocked ||
    failure?.key === 'NOT_FOUND' ||
    failure?.key === 'DEFAULT_SET' ||
    failure?.key === 'FORBIDDEN';
  const remove = () => {
    setPending(true);
    setFailure(undefined);
    api.removeSet(set).then(
      () => {
        toastQueue.add(
          { title: t('sets.deleted', { name: set.name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(true);
      },
      (error: unknown) => {
        const next = dispositionsError(error);
        setPending(false);
        setFailure(next);
        if (next.key === 'SET_IN_USE' || next.key === 'NOT_FOUND') onStale();
      },
    );
  };
  return (
    <Dialog
      isOpen
      role="alertdialog"
      describedBy={bodyId}
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={t(blocked ? 'sets.deleteBlockedTitle' : 'sets.deleteTitle', { name: set.name })}
      footer={(close) =>
        final ? (
          <Button onPress={close}>{t('close')}</Button>
        ) : (
          <>
            <Button variant="ghost" onPress={close}>
              {t('cancel')}
            </Button>
            <Button variant="danger" isDisabled={pending} onPress={remove}>
              {t('delete')}
            </Button>
          </>
        )
      }
    >
      <div id={bodyId} className="dp-form">
        {blocked ? (
          <>
            <p>{t('sets.deleteBlocked')}</p>
            <QueueList queues={queues} />
          </>
        ) : (
          <p>{t('sets.deleteBody')}</p>
        )}
        {failure && failure.key !== 'SET_IN_USE' ? (
          <p role="alert" className="dp-error">
            {tx(`errors.${failure.key}`, { name: set.name })}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
