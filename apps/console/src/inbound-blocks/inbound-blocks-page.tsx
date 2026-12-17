/**
 * #1327 (AM8): Routing › Blocked callers — numbers whose calls the tenant refuses, and the exceptions to them.
 *
 * - an Admin adds and removes rules; a Supervisor reads (`canEdit` comes from the API, which checks every request)
 * - a rule is never edited: removing it and adding another keeps the history plain
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  SearchField,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import { useShellTokens } from '../shell/tokens.js';
import {
  EXPIRY_CHOICES,
  InboundBlocksApiError,
  expiryOf,
  filterRules,
  hasEnded,
  type BlockEffect,
  type BlockKind,
  type BlockList,
  type BlockRule,
  type InboundBlocksApi,
} from './api.js';
import './inbound-blocks.css';

type Failure = 'SIGNED_OUT' | 'FORBIDDEN' | 'UNAVAILABLE' | 'UNKNOWN';
/** codes built at run time cannot be checked against the catalog type */
type LooseText = (key: string, options?: Record<string, unknown>) => string;
const TOAST_MS = 5000;
const NEVER = 'never';
/** the fields that say their own problem */
const INLINE = ['value', 'reason'];

function failureOf(error: unknown): Failure {
  if (!(error instanceof InboundBlocksApiError)) return 'UNKNOWN';
  if (error.status === 401) return 'SIGNED_OUT';
  if (error.status === 403) return 'FORBIDDEN';
  // the route exists only where the deployment turned the page on
  return error.status === 404 ? 'UNAVAILABLE' : 'UNKNOWN';
}

interface Draft {
  kind: BlockKind;
  value: string;
  effect: BlockEffect;
  reason: string;
  expiry: string;
}
/** a prefix reads as the start of a number */
const shownValue = (rule: BlockRule) => `${rule.value}${rule.kind === 'PREFIX' ? '…' : ''}`;

const EMPTY: Draft = { kind: 'NUMBER', value: '', effect: 'BLOCK', reason: '', expiry: NEVER };

export function InboundBlocksPage({
  api,
  onSignIn,
}: {
  api: InboundBlocksApi;
  onSignIn?: () => void;
}) {
  const { t, i18n } = useTranslation('inboundBlocks');
  const tx = t as unknown as LooseText;
  const ready = useShellTokens();
  const heading = useRef<HTMLHeadingElement>(null);
  const formError = useRef<HTMLParagraphElement>(null);
  const [data, setData] = useState<BlockList>();
  const [failure, setFailure] = useState<Failure>();
  const [round, setRound] = useState(0);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [problem, setProblem] = useState<{ code: string; field?: string }>();
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<BlockRule>();

  useEffect(() => {
    const controller = new AbortController();
    setFailure(undefined);
    api.list(controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setData(next);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFailure(failureOf(error));
      },
    );
    return () => controller.abort();
  }, [api, round]);

  const shown = useMemo(() => filterRules(data?.rules ?? [], query), [data, query]);
  const format = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language === 'en' ? 'en-GB' : 'th-TH', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    [i18n.language],
  );
  const when = (iso: string) => format.format(new Date(iso));

  const fail = (error: unknown) => {
    if (error instanceof InboundBlocksApiError && error.status === 401) {
      setFailure('SIGNED_OUT');
      return;
    }
    const code =
      error instanceof InboundBlocksApiError && error.code
        ? error.code
        : error instanceof InboundBlocksApiError && error.status === 403
          ? 'FORBIDDEN'
          : 'UNKNOWN';
    const field =
      error instanceof InboundBlocksApiError && error.field && INLINE.includes(error.field)
        ? error.field
        : undefined;
    setProblem({ code, ...(field ? { field } : {}) });
    // a problem of one field is told at the field; any other in the line under the form
    window.requestAnimationFrame(() =>
      (field
        ? document.querySelector<HTMLInputElement>(`[data-ib-field="${field}"] input`)
        : formError.current
      )?.focus(),
    );
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const missing = !draft.value.trim() ? 'value' : !draft.reason.trim() ? 'reason' : undefined;
    if (missing) {
      setProblem({ code: 'REQUIRED', field: missing });
      window.requestAnimationFrame(() =>
        document.querySelector<HTMLInputElement>(`[data-ib-field="${missing}"] input`)?.focus(),
      );
      return;
    }
    setSaving(true);
    setProblem(undefined);
    api
      .add({
        kind: draft.kind,
        value: draft.value,
        effect: draft.effect,
        reason: draft.reason.trim(),
        expiresAt: expiryOf(draft.expiry === NEVER ? null : Number(draft.expiry)),
      })
      .then((next) => {
        setData(next);
        setDraft({ ...EMPTY, kind: draft.kind, effect: draft.effect });
        toastQueue.add(
          { title: t('added', { value: next.rules[0]?.value ?? '' }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        // the form stays for the next number
        window.requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('[data-ib-field="value"] input')?.focus(),
        );
      }, fail)
      .finally(() => setSaving(false));
  };

  const remove = (rule: BlockRule, close: () => void) => {
    setSaving(true);
    api.remove(rule.id).then(
      (next) => {
        setData(next);
        setSaving(false);
        close();
        toastQueue.add(
          { title: t('removed', { value: rule.value }), tone: 'success' },
          { timeout: TOAST_MS },
        );
        // the row and its button are gone: the keyboard goes on from the search
        window.requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('.ib-search input')?.focus(),
        );
      },
      (error: unknown) => {
        setSaving(false);
        close();
        if (error instanceof InboundBlocksApiError && error.status === 404) {
          // someone else removed it: the list catches up, and the toast says so
          toastQueue.add({ title: t('errors.NOT_FOUND'), tone: 'info' }, { timeout: TOAST_MS });
          setRound((value) => value + 1);
          window.requestAnimationFrame(() =>
            document.querySelector<HTMLInputElement>('.ib-search input')?.focus(),
          );
          return;
        }
        fail(error);
      },
    );
  };

  const fieldError = (field: string) =>
    problem?.field !== field
      ? ''
      : problem.code === 'REQUIRED' || problem.code === 'VALIDATION_FAILED'
        ? tx(`fieldErrors.${field}.${problem.code}`)
        : tx(`errors.${problem.code}`, { defaultValue: t('errors.UNKNOWN') });
  const full = !!data && data.rules.length >= data.limit;

  if (!ready)
    return (
      <main className="ib-root" aria-busy="true">
        <p className="ib-muted">{t('loading')}</p>
      </main>
    );

  return (
    <main className="ib-root">
      <header className="ib-head">
        <h1 ref={heading} tabIndex={-1}>
          {t('title')}
        </h1>
        <p className="ib-muted">{t('intro')}</p>
      </header>

      {failure ? (
        <section role="alert" className="ib-alert">
          <p>{t(`load.${failure}`)}</p>
          {failure === 'SIGNED_OUT' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          {failure === 'UNKNOWN' ? (
            <Button
              onPress={() => {
                heading.current?.focus();
                setRound((value) => value + 1);
              }}
            >
              {t('retry')}
            </Button>
          ) : null}
        </section>
      ) : null}
      <p role="status" className="ib-hidden">
        {failure ? '' : data ? t('count', { count: data.rules.length }) : t('loading')}
      </p>

      {!data && !failure ? (
        // the shape of the page that replaces it, so nothing jumps
        <div className="ib-layout" aria-hidden="true">
          <div className="ib-main">
            <div className="ib-skeleton ib-skeleton-form" />
            <div className="ib-skeleton ib-skeleton-list" />
          </div>
          <div className="ib-skeleton ib-skeleton-help" />
        </div>
      ) : null}
      {data && !failure ? (
        <div className="ib-layout">
          <div className="ib-main">
            {data.canEdit ? (
              <section className="ib-card" aria-labelledby="ib-add-heading">
                <h2 id="ib-add-heading">{t('add.title')}</h2>
                <form className="ib-form" onSubmit={add} noValidate>
                  <Select
                    label={t('fields.effect')}
                    options={(['BLOCK', 'ALLOW'] as const).map((id) => ({
                      id,
                      label: t(`effect.${id}`),
                    }))}
                    selectedKey={draft.effect}
                    onSelectionChange={(key) =>
                      setDraft((current) => ({ ...current, effect: key as BlockEffect }))
                    }
                  />
                  <Select
                    label={t('fields.kind')}
                    options={(['NUMBER', 'PREFIX'] as const).map((id) => ({
                      id,
                      label: t(`kind.${id}`),
                    }))}
                    selectedKey={draft.kind}
                    onSelectionChange={(key) =>
                      setDraft((current) => ({ ...current, kind: key as BlockKind }))
                    }
                  />
                  <TextField
                    data-ib-field="value"
                    label={t(draft.kind === 'PREFIX' ? 'fields.prefix' : 'fields.value')}
                    description={t(draft.kind === 'PREFIX' ? 'add.prefixHint' : 'add.valueHint')}
                    inputMode="tel"
                    autoComplete="off"
                    value={draft.value}
                    isInvalid={!!fieldError('value')}
                    errorMessage={fieldError('value')}
                    onChange={(value) => {
                      setDraft((current) => ({ ...current, value }));
                      if (problem?.field === 'value') setProblem(undefined);
                    }}
                  />
                  <TextField
                    data-ib-field="reason"
                    label={t('fields.reason')}
                    maxLength={200}
                    value={draft.reason}
                    isInvalid={!!fieldError('reason')}
                    errorMessage={fieldError('reason')}
                    onChange={(reason) => {
                      setDraft((current) => ({ ...current, reason }));
                      if (problem?.field === 'reason') setProblem(undefined);
                    }}
                  />
                  <Select
                    label={t('fields.expiry')}
                    options={EXPIRY_CHOICES.map((days) => ({
                      id: days === null ? NEVER : String(days),
                      label: days === null ? t('expiry.never') : t('expiry.days', { count: days }),
                    }))}
                    selectedKey={draft.expiry}
                    onSelectionChange={(key) =>
                      setDraft((current) => ({ ...current, expiry: String(key) }))
                    }
                  />
                  <div className="ib-actions">
                    <Button type="submit" variant="primary" isDisabled={saving || full}>
                      {t(draft.effect === 'ALLOW' ? 'add.submitAllow' : 'add.submit')}
                    </Button>
                  </div>
                </form>
                <p
                  ref={formError}
                  tabIndex={-1}
                  role="alert"
                  className="ib-problem"
                  hidden={!problem || !!problem.field}
                >
                  {problem && !problem.field
                    ? tx(`errors.${problem.code}`, { defaultValue: t('errors.UNKNOWN') })
                    : ''}
                </p>
                {full ? <p className="ib-muted">{t('full', { limit: data.limit })}</p> : null}
              </section>
            ) : (
              <p className="ib-muted">{t('readOnly')}</p>
            )}

            <section className="ib-card" aria-labelledby="ib-list-heading">
              <div className="ib-list-head">
                <h2 id="ib-list-heading">{t('list.title')}</h2>
                <span className="ib-muted">
                  {t('list.count', { count: data.rules.length, limit: data.limit })}
                </span>
              </div>
              <SearchField
                className="ib-search"
                label={t('list.search')}
                value={query}
                onChange={setQuery}
              />
              {shown.length === 0 ? (
                // outside the table, which scrolls sideways on a narrow screen
                <p className="ib-empty">{t(data.rules.length ? 'list.noMatch' : 'list.empty')}</p>
              ) : (
                <div className="ib-scroll">
                  <Table aria-labelledby="ib-list-heading" className="ib-table">
                    <TableHeader>
                      <Column isRowHeader>{t('columns.number')}</Column>
                      <Column>{t('columns.effect')}</Column>
                      <Column>{t('columns.reason')}</Column>
                      <Column>{t('columns.refused')}</Column>
                      <Column>{t('columns.added')}</Column>
                      <Column>{t('columns.expires')}</Column>
                      {data.canEdit ? <Column>{t('columns.actions')}</Column> : null}
                    </TableHeader>
                    <TableBody items={shown}>
                      {(rule) => (
                        <Row id={rule.id}>
                          <Cell>
                            <span className="ib-number">{shownValue(rule)}</span>
                            <span className="ib-muted ib-block">{t(`kind.${rule.kind}`)}</span>
                          </Cell>
                          <Cell>
                            <Badge
                              tone={
                                hasEnded(rule)
                                  ? 'neutral'
                                  : rule.effect === 'BLOCK'
                                    ? 'critical'
                                    : 'success'
                              }
                            >
                              {t(`effect.${rule.effect}`)}
                            </Badge>
                          </Cell>
                          <Cell>{rule.reason}</Cell>
                          <Cell>
                            {rule.effect === 'BLOCK' ? (
                              <>
                                <span className="ib-block">
                                  {t('list.calls', { count: rule.hitCount })}
                                </span>
                                {rule.lastHitAt ? (
                                  <span className="ib-muted ib-block">
                                    {t('list.last', { time: when(rule.lastHitAt) })}
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <span className="ib-muted">{t('list.notCounted')}</span>
                            )}
                          </Cell>
                          <Cell>
                            <span className="ib-block">{when(rule.createdAt)}</span>
                            {rule.createdBy ? (
                              <span className="ib-muted ib-block">{rule.createdBy}</span>
                            ) : null}
                          </Cell>
                          <Cell>
                            {rule.expiresAt ? (
                              hasEnded(rule) ? (
                                <Badge tone="neutral">{t('list.ended')}</Badge>
                              ) : (
                                when(rule.expiresAt)
                              )
                            ) : (
                              <span className="ib-muted">{t('expiry.never')}</span>
                            )}
                          </Cell>
                          {data.canEdit ? (
                            <Cell>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={t('remove.label', { value: shownValue(rule) })}
                                // the table keeps rendered rows: their state must not depend on this page's
                                onPress={() => setRemoving(rule)}
                              >
                                {t('remove.button')}
                              </Button>
                            </Cell>
                          ) : null}
                        </Row>
                      )}
                    </TableBody>
                  </Table>
                </div>
              )}
            </section>
          </div>

          <aside className="ib-help" aria-labelledby="ib-help-heading">
            <h2 id="ib-help-heading">{t('help.title')}</h2>
            <ul>
              <li>{t('help.refused')}</li>
              <li>{t('help.specific')}</li>
              <li>{t('help.numbers')}</li>
              <li>{t('help.hidden')}</li>
              <li>{t('help.channels')}</li>
            </ul>
          </aside>
        </div>
      ) : null}

      {removing ? (
        <Dialog
          isOpen
          role="alertdialog"
          title={t('remove.title', { value: shownValue(removing) })}
          describedBy="ib-remove-detail"
          onOpenChange={(open) => {
            if (!open) setRemoving(undefined);
          }}
          footer={(close) => (
            <>
              <Button variant="ghost" onPress={close}>
                {t('remove.cancel')}
              </Button>
              <Button variant="danger" isDisabled={saving} onPress={() => remove(removing, close)}>
                {t('remove.confirm')}
              </Button>
            </>
          )}
        >
          <p id="ib-remove-detail" className="ib-dialog-text">
            {t(removing.effect === 'BLOCK' ? 'remove.detailBlock' : 'remove.detailAllow')}
          </p>
        </Dialog>
      ) : null}
    </main>
  );
}
