/**
 * #1214: Routing › Business hours — the schedules flows read, and the closure sets those schedules observe.
 *
 * - an Admin adds, changes and deletes; a Supervisor reads (`canEdit` comes from the API, which checks
 *   the role again on every request)
 * - a schedule that a published flow reads, and a set that a schedule observes, cannot be deleted
 * - "now" is what the saved schedule answers at the moment the list was read
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  Tab,
  Table,
  TableBody,
  TableHeader,
  TabList,
  TabPanel,
  Tabs,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import type { BusinessHoursApi, BusinessHoursList, ClosureSet, Schedule } from './api.js';
import { ClosureSetEditor } from './closure-set-editor.js';
import {
  dateText,
  focusLater,
  nowText,
  useLoad,
  userName,
  useText,
  weeklyLines,
} from './common.js';
import {
  businessHoursError,
  localToday,
  nextClosure,
  weeklySummary,
  type BusinessHoursErrorKey,
} from './model.js';
import { ScheduleEditor } from './schedule-editor.js';
import './business-hours.css';

type TabId = 'schedules' | 'closures';
type Editing =
  | { kind: 'schedule'; schedule: Schedule | null }
  | { kind: 'closureSet'; set: ClosureSet | null }
  | null;
type Removing = { kind: 'schedule'; item: Schedule } | { kind: 'closureSet'; item: ClosureSet };

const TOAST_MS = 5000;
/** the list is read again once the earliest "opens/closes at" has passed, but never in a tight loop */
const REFRESH_MIN_MS = 30_000;
const REFRESH_MAX_MS = 6 * 60 * 60 * 1000;

export function BusinessHoursPage({
  api,
  onSignIn,
}: {
  api: BusinessHoursApi;
  onSignIn?: () => void;
}) {
  const { t, tx } = useText();
  const ready = useShellTokens();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [state, reload] = useLoad(() => api.list(), 'business-hours');
  const [tab, setTab] = useState<TabId>('schedules');
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<Removing | null>(null);
  const data = state.data;

  useEffect(() => {
    if (!data || editing) return;
    const next = data.schedules
      .flatMap((schedule) => (schedule.changesAt ? [Date.parse(schedule.changesAt)] : []))
      .sort((a, b) => a - b)[0];
    if (next === undefined) return;
    const wait = Math.max(next - Date.now() + 1500, REFRESH_MIN_MS);
    if (wait > REFRESH_MAX_MS) return;
    const timer = window.setTimeout(reload, wait);
    return () => window.clearTimeout(timer);
  }, [data, editing, reload]);

  /** the control that opened the editor or the dialog, so that closing puts the focus back on it */
  const opener = useRef<string | null>(null);
  const focusOpener = () =>
    focusLater(
      () =>
        (opener.current ? document.querySelector<HTMLElement>(opener.current) : null) ??
        headingRef.current,
    );
  const edit = (next: NonNullable<Editing>, from: string) => {
    opener.current = from;
    setEditing(next);
  };
  const closeEditor = (changed: boolean, removed = false) => {
    // a new item has no row yet and a deleted one has none any more: start again from the heading
    if (removed || (changed && opener.current?.startsWith('[data-bh-add'))) opener.current = null;
    setEditing(null);
    if (changed) reload();
    focusOpener();
  };

  if (!ready)
    return (
      <main className="bh-root" aria-busy="true">
        <p className="bh-muted">{t('loading')}</p>
      </main>
    );

  const failure = state.status === 'failed' ? businessHoursError(state.error) : undefined;
  return (
    <main className="bh-root">
      <header className="bh-head">
        <h1 ref={headingRef} tabIndex={-1}>
          {t('title')}
        </h1>
        <p className="bh-muted">{t('intro')}</p>
      </header>

      {failure ? (
        <section role="alert" className="bh-alert">
          <p>{tx(`errors.${failure.key}`)}</p>
          {failure.key === 'SIGNED_OUT' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          {failure.key !== 'FORBIDDEN' && failure.key !== 'UNAVAILABLE' ? (
            <Button onPress={reload}>{t('retry')}</Button>
          ) : null}
        </section>
      ) : null}

      {!data && state.status === 'loading' ? <ListSkeleton label={t('loading')} /> : null}

      {data && editing?.kind === 'schedule' ? (
        <ScheduleEditor
          key={editing.schedule?.id ?? 'new'}
          api={api}
          data={data}
          schedule={editing.schedule}
          onClose={closeEditor}
          onDelete={(item) => setRemoving({ kind: 'schedule', item })}
        />
      ) : null}
      {data && editing?.kind === 'closureSet' ? (
        <ClosureSetEditor
          key={editing.set?.id ?? 'new'}
          api={api}
          data={data}
          set={editing.set}
          onClose={closeEditor}
          onDelete={(item) => setRemoving({ kind: 'closureSet', item })}
        />
      ) : null}

      {data && !editing ? (
        <>
          {!data.canEdit ? <p className="bh-note">{t('readOnly')}</p> : null}
          <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key as TabId)}>
            <TabList aria-label={t('tabs.label')}>
              <Tab id="schedules">{t('tabs.schedules')}</Tab>
              <Tab id="closures">{t('tabs.closures')}</Tab>
            </TabList>
            <TabPanel id="schedules" className="bh-panel">
              <ScheduleList
                data={data}
                stale={state.status === 'loading'}
                onEdit={(schedule) =>
                  edit(
                    { kind: 'schedule', schedule },
                    schedule ? `[data-bh-open="${schedule.id}"]` : '[data-bh-add="schedule"]',
                  )
                }
                onDelete={(item) => {
                  opener.current = `[data-bh-delete="${item.id}"]`;
                  setRemoving({ kind: 'schedule', item });
                }}
              />
            </TabPanel>
            <TabPanel id="closures" className="bh-panel">
              <ClosureSetList
                data={data}
                stale={state.status === 'loading'}
                onEdit={(set) =>
                  edit(
                    { kind: 'closureSet', set },
                    set ? `[data-bh-open="${set.id}"]` : '[data-bh-add="closureSet"]',
                  )
                }
                onDelete={(item) => {
                  opener.current = `[data-bh-delete="${item.id}"]`;
                  setRemoving({ kind: 'closureSet', item });
                }}
              />
            </TabPanel>
          </Tabs>
        </>
      ) : null}

      {removing ? (
        <RemoveDialog
          api={api}
          removing={removing}
          onClose={(removed) => {
            setRemoving(null);
            if (removed) closeEditor(true, true);
            // cancelled from the list: back on the row's delete button (the editor keeps its own focus)
            else if (!editing) focusOpener();
          }}
          onStale={reload}
        />
      ) : null}
    </main>
  );
}

function ListSkeleton({ label }: { label: string }) {
  return (
    <div className="bh-skeleton" role="status" aria-label={label}>
      <span className="bh-skeleton-tabs" />
      <span className="bh-skeleton-bar" />
      {Array.from({ length: 4 }, (_, index) => (
        <span key={index} className="bh-skeleton-row" />
      ))}
    </div>
  );
}

function ScheduleList({
  data,
  stale,
  onEdit,
  onDelete,
}: {
  data: BusinessHoursList;
  stale: boolean;
  onEdit(schedule: Schedule | null): void;
  onDelete(schedule: Schedule): void;
}) {
  const { t, tx, locale } = useText();
  const full = data.schedules.length >= data.limits.schedules;
  const now = new Date();
  const setName = (id: string | null) =>
    data.closureSets.find((set) => set.id === id)?.name ?? t('schedules.noClosures');
  return (
    <>
      <div className="bh-toolbar">
        <p className="bh-muted">
          {full && data.canEdit
            ? t('schedules.limit', { limit: data.limits.schedules })
            : t('schedules.hint')}
        </p>
        {data.canEdit ? (
          <Button
            variant="primary"
            data-bh-add="schedule"
            isDisabled={full}
            onPress={() => onEdit(null)}
          >
            {t('schedules.add')}
          </Button>
        ) : null}
      </div>
      {data.schedules.length === 0 ? (
        <div className="bh-empty">
          <p>
            <strong>{t('schedules.empty')}</strong>
          </p>
          <p className="bh-muted">
            {data.canEdit ? t('schedules.emptyAction') : t('schedules.emptyReadOnly')}
          </p>
        </div>
      ) : (
        <div className="bh-scroll" data-stale={stale || undefined}>
          <Table aria-label={t('schedules.list')}>
            <TableHeader>
              <Column isRowHeader>{t('schedules.name')}</Column>
              <Column>{t('schedules.hours')}</Column>
              <Column>{t('schedules.now')}</Column>
              <Column>{t('schedules.closures')}</Column>
              <Column>{t('schedules.usedBy')}</Column>
              <Column>{t('schedules.status')}</Column>
              <Column>{t('schedules.action')}</Column>
            </TableHeader>
            <TableBody>
              {data.schedules.map((schedule) => {
                const lines = weeklyLines(weeklySummary(schedule.weekly), tx);
                const current = nowText(schedule, now, tx, locale);
                return (
                  <Row key={schedule.id} id={schedule.id}>
                    <Cell>
                      <span className="bh-name bh-strong">{schedule.name}</span>
                    </Cell>
                    <Cell>
                      <span className="bh-stack">
                        {lines.length ? (
                          lines.map((line) => (
                            <span key={line} className="bh-nowrap">
                              {line}
                            </span>
                          ))
                        ) : (
                          <span>{t('schedules.never')}</span>
                        )}
                        <span className="bh-muted">{schedule.timezone}</span>
                      </span>
                    </Cell>
                    <Cell>
                      <span className="bh-stack">
                        <span className="bh-strong">{current.state}</span>
                        <span className="bh-muted bh-nowrap">{current.detail}</span>
                      </span>
                    </Cell>
                    <Cell>
                      <span className="bh-wrap">{setName(schedule.closureSetId)}</span>
                    </Cell>
                    <Cell>
                      {schedule.usedBy.length ? (
                        <span className="bh-stack">
                          {schedule.usedBy.map((user) => (
                            <span key={user.id} className="bh-wrap">
                              {userName(user, tx)}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="bh-muted">{t('schedules.notUsed')}</span>
                      )}
                    </Cell>
                    <Cell>
                      <Badge tone={schedule.status === 'ACTIVE' ? 'success' : 'neutral'}>
                        {t(`schedules.status${schedule.status}`)}
                      </Badge>
                    </Cell>
                    <Cell>
                      <span className="bh-row-actions">
                        <Button
                          size="sm"
                          data-bh-open={schedule.id}
                          aria-label={t(
                            data.canEdit ? 'schedules.editItem' : 'schedules.viewItem',
                            {
                              name: schedule.name,
                            },
                          )}
                          onPress={() => onEdit(schedule)}
                        >
                          {data.canEdit ? t('edit') : t('view')}
                        </Button>
                        {data.canEdit ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            data-bh-delete={schedule.id}
                            aria-label={t('schedules.deleteItem', { name: schedule.name })}
                            onPress={() => onDelete(schedule)}
                          >
                            {t('delete')}
                          </Button>
                        ) : null}
                      </span>
                    </Cell>
                  </Row>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}

function ClosureSetList({
  data,
  stale,
  onEdit,
  onDelete,
}: {
  data: BusinessHoursList;
  stale: boolean;
  onEdit(set: ClosureSet | null): void;
  onDelete(set: ClosureSet): void;
}) {
  const { t, locale } = useText();
  const full = data.closureSets.length >= data.limits.closureSets;
  const today = localToday();
  return (
    <>
      <div className="bh-toolbar">
        <p className="bh-muted">
          {full && data.canEdit
            ? t('closures.limit', { limit: data.limits.closureSets })
            : t('closures.hint')}
        </p>
        {data.canEdit ? (
          <Button
            variant="primary"
            data-bh-add="closureSet"
            isDisabled={full}
            onPress={() => onEdit(null)}
          >
            {t('closures.add')}
          </Button>
        ) : null}
      </div>
      {data.closureSets.length === 0 ? (
        <div className="bh-empty">
          <p>
            <strong>{t('closures.empty')}</strong>
          </p>
          <p className="bh-muted">
            {data.canEdit ? t('closures.emptyAction') : t('closures.emptyReadOnly')}
          </p>
        </div>
      ) : (
        <div className="bh-scroll" data-stale={stale || undefined}>
          <Table aria-label={t('closures.list')}>
            <TableHeader>
              <Column isRowHeader>{t('closures.name')}</Column>
              <Column>{t('closures.countColumn')}</Column>
              <Column>{t('closures.next')}</Column>
              <Column>{t('closures.usedBy')}</Column>
              <Column>{t('closures.action')}</Column>
            </TableHeader>
            <TableBody>
              {data.closureSets.map((set) => {
                const next = nextClosure(set.closures, today);
                return (
                  <Row key={set.id} id={set.id}>
                    <Cell>
                      <span className="bh-name bh-strong">{set.name}</span>
                    </Cell>
                    <Cell>{t('closures.count', { count: set.closures.length })}</Cell>
                    <Cell>
                      {next ? (
                        <span className="bh-stack">
                          <span className="bh-wrap">{next.closure.name}</span>
                          <span className="bh-muted">{dateText(next.date, locale, true)}</span>
                        </span>
                      ) : (
                        <span className="bh-muted">{t('closures.noNext')}</span>
                      )}
                    </Cell>
                    <Cell>
                      {set.usedBy.length ? (
                        <span className="bh-wrap">
                          {set.usedBy.map((schedule) => schedule.name).join(', ')}
                        </span>
                      ) : (
                        <span className="bh-muted">{t('closures.notUsed')}</span>
                      )}
                    </Cell>
                    <Cell>
                      <span className="bh-row-actions">
                        <Button
                          size="sm"
                          data-bh-open={set.id}
                          aria-label={t(data.canEdit ? 'closures.editItem' : 'closures.viewItem', {
                            name: set.name,
                          })}
                          onPress={() => onEdit(set)}
                        >
                          {data.canEdit ? t('edit') : t('view')}
                        </Button>
                        {data.canEdit ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            data-bh-delete={set.id}
                            aria-label={t('closures.deleteItem', { name: set.name })}
                            onPress={() => onDelete(set)}
                          >
                            {t('delete')}
                          </Button>
                        ) : null}
                      </span>
                    </Cell>
                  </Row>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}

/** confirms a delete by name; what is still in use is explained instead of offered */
function RemoveDialog({
  api,
  removing,
  onClose,
  onStale,
}: {
  api: BusinessHoursApi;
  removing: Removing;
  onClose(removed: boolean): void;
  /** the list changed under the dialog: read it again */
  onStale(): void;
}) {
  const { t, tx } = useText();
  const bodyId = useId();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<BusinessHoursErrorKey>();
  const section = removing.kind === 'schedule' ? 'schedules' : 'closures';
  const name = removing.item.name;
  const blocked = removing.item.usedBy.length > 0;
  // trying again cannot help once the item is in use, gone, or changed by someone else
  const final =
    blocked ||
    failure === 'IN_USE' ||
    failure === 'NOT_FOUND' ||
    failure === 'REVISION_CONFLICT' ||
    failure === 'FORBIDDEN';
  const remove = () => {
    setPending(true);
    setFailure(undefined);
    (removing.kind === 'schedule'
      ? api.removeSchedule(removing.item)
      : api.removeClosureSet(removing.item)
    ).then(
      () => {
        toastQueue.add(
          { title: t(`${section}.deleted`, { name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(true);
      },
      (error: unknown) => {
        const { key } = businessHoursError(error);
        setPending(false);
        setFailure(key);
        if (key === 'REVISION_CONFLICT' || key === 'NOT_FOUND' || key === 'IN_USE') onStale();
      },
    );
  };
  return (
    <Dialog
      isOpen
      role="alertdialog"
      describedBy={bodyId}
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={t(blocked ? `${section}.deleteBlockedTitle` : `${section}.deleteTitle`, { name })}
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
      <div id={bodyId} className="bh-form">
        {blocked ? (
          <>
            <p>{t(`${section}.deleteBlocked`)}</p>
            <ul className="bh-lines">
              {removing.item.usedBy.map((user) => (
                <li key={user.id}>{userName(user, tx)}</li>
              ))}
            </ul>
          </>
        ) : (
          <p>{t(`${section}.deleteBody`)}</p>
        )}
        {failure ? (
          <p role="alert" className="bh-error">
            {tx(`errors.${failure}`)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
