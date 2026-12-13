/**
 * #1214: one closure set — its name and the list of closures. A closure is edited in a dialog and kept in
 * the draft; the whole set is saved at once and the API checks it again.
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  Button,
  Cell,
  Checkbox,
  Column,
  Dialog,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import type { BusinessHoursApi, BusinessHoursList, ClosureSet } from './api.js';
import { dateText, focusFirstInvalid, focusLater, useText, useUnsavedGuard } from './common.js';
import {
  businessHoursError,
  closureInput,
  closureProblem,
  closureSetDraft,
  closureSetInput,
  closureSetProblems,
  hasClosureSetProblems,
  localToday,
  NAME_MAX,
  newClosureDraft,
  sameClosureSet,
  sortClosures,
  withThaiHolidays,
  type BusinessHoursErrorKey,
  type ClosureDraft,
  type ClosureProblem,
  type ClosureSetDraft,
} from './model.js';

const TOAST_MS = 5000;

export function ClosureSetEditor({
  api,
  data,
  set,
  onClose,
  onDelete,
}: {
  api: BusinessHoursApi;
  data: BusinessHoursList;
  /** `null` = a new set */
  set: ClosureSet | null;
  /** `changed` = the list must be read again */
  onClose(changed: boolean): void;
  onDelete(set: ClosureSet): void;
}) {
  const { t, tx, locale } = useText();
  const headingId = useId();
  const addId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const [baseline] = useState<ClosureSetDraft>(() =>
    set ? closureSetDraft(set) : { name: '', closures: [] },
  );
  const [draft, setDraft] = useState(baseline);
  const [attempted, setAttempted] = useState(false);
  /** counts the saves that did not go through, so each one moves the focus again */
  const [failed, setFailed] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<{ key: BusinessHoursErrorKey; field?: string }>();
  const [item, setItem] = useState<{ draft: ClosureDraft; isNew: boolean } | null>(null);
  const [notice, setNotice] = useState<string>();
  const canEdit = data.canEdit;
  const limit = data.limits.closuresPerSet;
  const full = draft.closures.length >= limit;
  const problems = closureSetProblems(draft);
  const invalid = attempted && hasClosureSetProblems(problems);
  const dirty = canEdit && !sameClosureSet(draft, baseline);
  useUnsavedGuard(dirty);
  useEffect(() => headingRef.current?.focus(), []);
  useEffect(() => {
    // a save that did not go through lands on the first field to fix, or on the message when no field is at fault
    if (failed > 0 && !focusFirstInvalid(rootRef.current)) alertRef.current?.focus();
  }, [failed]);

  const change = (next: ClosureSetDraft) => {
    setDraft(next);
    setFailure(undefined);
    setNotice(undefined);
  };
  const leave = () => {
    if (!dirty || window.confirm(t('discard'))) onClose(false);
  };
  const addThaiHolidays = () => {
    const result = withThaiHolidays(
      draft,
      Number(localToday().slice(0, 4)),
      (id) => t(`closures.holidays.${id}`),
      limit - draft.closures.length,
    );
    change(result.draft);
    setNotice(
      result.added
        ? t('closures.thaiHolidaysAdded', { count: result.added })
        : t('closures.thaiHolidaysNone'),
    );
  };
  const save = () => {
    setAttempted(true);
    setFailure(undefined);
    setNotice(undefined);
    if (hasClosureSetProblems(problems)) return setFailed((count) => count + 1);
    setSaving(true);
    const input = closureSetInput(draft);
    (set ? api.saveClosureSet(set, input) : api.createClosureSet(input)).then(
      () => {
        toastQueue.add(
          { title: t('closures.saved', { name: input.name }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        onClose(true);
      },
      (error: unknown) => {
        setSaving(false);
        setFailure(businessHoursError(error));
        setFailed((count) => count + 1);
      },
    );
  };

  const nameError =
    attempted && problems.name
      ? t(`closures.problems.${problems.name}`)
      : failure?.key === 'NAME_TAKEN'
        ? t('errors.NAME_TAKEN')
        : undefined;
  const stale = failure?.key === 'REVISION_CONFLICT' || failure?.key === 'NOT_FOUND';
  const message = invalid ? t('fixFirst') : failure ? tx(`errors.${failure.key}`) : undefined;
  const datesOf = (closure: ClosureDraft) => {
    const start = dateText(closure.startDate, locale, !closure.recursYearly);
    return closure.endDate === closure.startDate
      ? start
      : `${start} – ${dateText(closure.endDate, locale, !closure.recursYearly)}`;
  };
  const timeOf = (closure: ClosureDraft) => {
    if (closure.allDay) return t('closures.wholeDay');
    return `${closure.startTime}–${closureInput(closure).endTime ?? ''}`;
  };

  return (
    <section ref={rootRef} className="bh-editor" aria-labelledby={headingId}>
      <div className="bh-editor-head">
        <Button variant="ghost" size="sm" onPress={leave}>
          <span aria-hidden="true">←</span> {t('back')}
        </Button>
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>
          {!set
            ? t('closures.addTitle')
            : canEdit
              ? t('closures.editTitle', { name: set.name })
              : set.name}
        </h2>
      </div>
      {!canEdit ? <p className="bh-note">{t('readOnly')}</p> : null}
      <div className="bh-editor-layout">
        <div className="bh-editor-main">
          <section className="bh-card" aria-labelledby={`${headingId}-name`}>
            <h3 id={`${headingId}-name`}>{t('schedules.general')}</h3>
            <div className="bh-fields">
              <TextField
                label={t('closures.nameLabel')}
                description={canEdit ? t('closures.nameHint') : undefined}
                value={draft.name}
                maxLength={NAME_MAX}
                isRequired
                isReadOnly={!canEdit}
                isInvalid={!!nameError}
                errorMessage={nameError}
                onChange={(name) => change({ ...draft, name })}
              />
            </div>
          </section>

          <section className="bh-card" aria-labelledby={`${headingId}-items`}>
            <h3 id={`${headingId}-items`}>{t('closures.items')}</h3>
            <p className="bh-muted">{t('closures.itemsHint')}</p>
            {canEdit ? (
              <div className="bh-item-tools">
                <div className="bh-toolbar-actions">
                  <Button
                    id={addId}
                    isDisabled={full}
                    onPress={() => setItem({ draft: newClosureDraft(localToday()), isNew: true })}
                  >
                    {t('closures.addItem')}
                  </Button>
                  <Button variant="ghost" isDisabled={full} onPress={addThaiHolidays}>
                    {t('closures.thaiHolidays')}
                  </Button>
                </div>
                <p className="bh-muted">
                  {full ? t('closures.itemsLimit', { limit }) : t('closures.thaiHolidaysHint')}
                </p>
              </div>
            ) : null}
            {canEdit ? (
              <p className="bh-notice" role="status">
                {notice}
              </p>
            ) : null}
            {draft.closures.length === 0 ? (
              <p className="bh-empty">{t('closures.itemsEmpty')}</p>
            ) : (
              <div className="bh-scroll">
                <Table aria-label={t('closures.itemsList')}>
                  <TableHeader>
                    <Column isRowHeader>{t('closures.itemName')}</Column>
                    <Column>{t('closures.dates')}</Column>
                    <Column>{t('closures.time')}</Column>
                    <Column>{t('closures.repeat')}</Column>
                    {canEdit ? <Column>{t('closures.action')}</Column> : null}
                  </TableHeader>
                  <TableBody>
                    {draft.closures.map((closure) => (
                      <Row key={closure.key} id={closure.key}>
                        <Cell>
                          <span className="bh-wrap">{closure.name}</span>
                          {attempted && problems.closures[closure.key] ? (
                            <span className="bh-error bh-block">
                              {t(`closures.problems.${problems.closures[closure.key]!}`)}
                            </span>
                          ) : null}
                        </Cell>
                        <Cell>
                          <span className="bh-nowrap">{datesOf(closure)}</span>
                        </Cell>
                        <Cell>
                          <span className="bh-nowrap">{timeOf(closure)}</span>
                        </Cell>
                        <Cell>
                          <span className="bh-nowrap">
                            {closure.recursYearly ? t('closures.yearly') : t('closures.once')}
                          </span>
                        </Cell>
                        {canEdit ? (
                          <Cell>
                            <span className="bh-row-actions">
                              <Button
                                size="sm"
                                aria-label={t('closures.editItemOf', { name: closure.name })}
                                onPress={() => setItem({ draft: closure, isNew: false })}
                              >
                                {t('edit')}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={t('closures.removeItemOf', { name: closure.name })}
                                onPress={() => {
                                  change({
                                    ...draft,
                                    closures: draft.closures.filter(
                                      (other) => other.key !== closure.key,
                                    ),
                                  });
                                  // the table moves the focus to the next row by itself; with the
                                  // last row the table goes too, so go to the button that adds one
                                  if (draft.closures.length === 1)
                                    focusLater(() => document.getElementById(addId));
                                }}
                              >
                                {t('delete')}
                              </Button>
                            </span>
                          </Cell>
                        ) : null}
                      </Row>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </section>
        </div>

        <aside className="bh-editor-side">
          <section className="bh-card" aria-labelledby={`${headingId}-summary`}>
            <h3 id={`${headingId}-summary`}>{t('closures.summary')}</h3>
            <p>{t('closures.countSummary', { count: draft.closures.length })}</p>
            {set ? (
              <div>
                <p className="bh-muted">{t('closures.usedByTitle')}</p>
                {set.usedBy.length ? (
                  <ul className="bh-lines">
                    {set.usedBy.map((schedule) => (
                      <li key={schedule.id}>{schedule.name}</li>
                    ))}
                  </ul>
                ) : (
                  <p>{t('closures.notUsed')}</p>
                )}
              </div>
            ) : null}
            {message ? (
              <p ref={alertRef} tabIndex={-1} role="alert" className="bh-error">
                {message}
              </p>
            ) : null}
            <div className="bh-actions">
              {stale ? (
                <Button variant="primary" onPress={() => onClose(true)}>
                  {t('loadLatest')}
                </Button>
              ) : canEdit ? (
                <Button variant="primary" isDisabled={saving} onPress={save}>
                  {saving ? t('saving') : t('save')}
                </Button>
              ) : null}
              <Button variant={canEdit ? 'ghost' : 'secondary'} onPress={leave}>
                {canEdit ? t('cancel') : t('back')}
              </Button>
            </div>
            {canEdit && set ? (
              <div className="bh-danger">
                <Button variant="danger" isDisabled={saving} onPress={() => onDelete(set)}>
                  {t('delete')}
                </Button>
              </div>
            ) : null}
          </section>
        </aside>
      </div>
      {item ? (
        <ClosureDialog
          initial={item.draft}
          isNew={item.isNew}
          onClose={(result) => {
            setItem(null);
            if (!result) return;
            change({
              ...draft,
              closures: sortClosures(
                item.isNew
                  ? [...draft.closures, result]
                  : draft.closures.map((other) => (other.key === result.key ? result : other)),
              ),
            });
          }}
        />
      ) : null}
    </section>
  );
}

function ClosureDialog({
  initial,
  isNew,
  onClose,
}: {
  initial: ClosureDraft;
  isNew: boolean;
  /** the closure to keep, or nothing when the dialog was cancelled */
  onClose(result?: ClosureDraft): void;
}) {
  const { t } = useText();
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(initial);
  const [problem, setProblem] = useState<ClosureProblem>();
  const [failed, setFailed] = useState(0);
  useEffect(() => {
    if (failed > 0) focusFirstInvalid(formRef.current);
  }, [failed]);
  const patch = (change: Partial<ClosureDraft>) => {
    setDraft((current) => ({ ...current, ...change }));
    setProblem(undefined);
  };
  const confirm = () => {
    const found = closureProblem(draft);
    if (found) {
      setProblem(found);
      return setFailed((count) => count + 1);
    }
    onClose({ ...draft, name: draft.name.trim() });
  };
  const on = (...kinds: ClosureProblem[]) =>
    problem && kinds.includes(problem) ? t(`closures.problems.${problem}`) : undefined;
  const nameError = on('nameRequired');
  const endError = on('dateRequired', 'endBeforeStart', 'yearlyTooLong');
  const timeError = on('timeRequired', 'endNotAfterStart');
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={
        isNew ? t('closures.itemAddTitle') : t('closures.itemEditTitle', { name: initial.name })
      }
      footer={(close) => (
        <>
          <Button variant="ghost" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId}>
            {t('closures.itemConfirm')}
          </Button>
        </>
      )}
    >
      {/* a form so that Enter in a field confirms; the page checks the values itself */}
      <form
        id={formId}
        ref={formRef}
        className="bh-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          confirm();
        }}
      >
        <TextField
          label={t('closures.itemName')}
          value={draft.name}
          maxLength={NAME_MAX}
          isRequired
          autoFocus
          isInvalid={!!nameError}
          errorMessage={nameError}
          onChange={(name) => patch({ name })}
        />
        <div className="bh-form-pair">
          <TextField
            label={t('closures.startDate')}
            type="date"
            value={draft.startDate}
            isRequired
            isInvalid={problem === 'dateRequired'}
            onChange={(startDate) =>
              // a single day is the usual case: the end follows the start until it is set apart
              patch({
                startDate,
                ...(draft.endDate === draft.startDate ? { endDate: startDate } : {}),
              })
            }
          />
          <TextField
            label={t('closures.endDate')}
            type="date"
            value={draft.endDate}
            isRequired
            isInvalid={!!endError}
            errorMessage={endError}
            onChange={(endDate) => patch({ endDate })}
          />
        </div>
        <Checkbox
          isSelected={draft.allDay}
          onChange={(allDay) =>
            patch(
              allDay
                ? { allDay, startTime: '', endTime: '' }
                : { allDay, startTime: '12:00', endTime: '00:00' },
            )
          }
        >
          {t('closures.allDay')}
        </Checkbox>
        {draft.allDay ? null : (
          <div className="bh-form-pair">
            <TextField
              label={t('closures.startTime')}
              type="time"
              value={draft.startTime}
              isInvalid={!!timeError}
              onChange={(startTime) => patch({ startTime })}
            />
            <TextField
              label={t('closures.endTime')}
              description={t('closures.timeHint')}
              type="time"
              value={draft.endTime}
              isInvalid={!!timeError}
              errorMessage={timeError}
              onChange={(endTime) => patch({ endTime })}
            />
          </div>
        )}
        <Checkbox
          isSelected={draft.recursYearly}
          onChange={(recursYearly) => patch({ recursYearly })}
        >
          {t('closures.recursYearly')}
        </Checkbox>
      </form>
    </Dialog>
  );
}
