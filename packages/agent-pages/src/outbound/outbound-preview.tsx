/**
 * #1086 "Preview campaigns" for a team's Supervisor (their own team) or an Admin (every team): the campaigns,
 * creating and editing one, adding customers from Customer 360, starting and pausing it, and where each customer
 * stands. Who may do what is checked by the API on every request; this page shows what it answers.
 */
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Checkbox,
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
  useInShell,
} from '@d-contact/ui-react';
import { useLoad } from '../wfm/common.js';
import {
  OutboundApiError,
  type Campaign,
  type CampaignOptions,
  type CampaignStatus,
  type OutboundApi,
  type OutboundCustomer,
  type OutboundCustomerSearch,
  type Purpose,
  type RecordStatus,
} from './api.js';
import {
  DEFAULT_FORM,
  editable,
  nextStatuses,
  outboundErrorKey,
  readForm,
  type CampaignForm,
  type FormField,
} from './model.js';
import './outbound.css';

interface Props {
  api: OutboundApi;
  customers: OutboundCustomerSearch;
  onSignIn?: () => void;
}

const STATUS_TONE = {
  DRAFT: 'neutral',
  RUNNING: 'success',
  PAUSED: 'attention',
  COMPLETED: 'neutral',
} as const;
const RECORD_TONE = {
  READY: 'info',
  HELD: 'accent',
  DIALING: 'accent',
  CONNECTED: 'accent',
  DONE: 'success',
  EXHAUSTED: 'neutral',
  SUPPRESSED: 'critical',
} as const;
const RECORD_STATUSES: RecordStatus[] = [
  'READY',
  'HELD',
  'DIALING',
  'CONNECTED',
  'DONE',
  'EXHAUSTED',
  'SUPPRESSED',
];
const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const PURPOSES: Purpose[] = ['SERVICE', 'COLLECTION', 'MARKETING'];
const TOAST_MS = 5000;

export function OutboundPreviewPage({ api, customers, onSignIn }: Props) {
  const { t } = useTranslation('outbound');
  // #1185 U5: inside a shell the page is part of its main landmark
  const Root = useInShell() ? 'div' : 'main';
  const [list, reload] = useLoad(() => api.campaigns(), 'campaigns');
  const [options] = useLoad(() => api.options(), 'options');
  const [openId, setOpenId] = useState<string | null>(null);
  const [form, setForm] = useState<{ campaign?: Campaign } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // where focus goes after the view changes: the page heading, or the open button of the campaign just left
  const [focusNext, setFocusNext] = useState<{ heading: true } | { openButton: string } | null>(
    null,
  );
  useEffect(() => {
    if (!focusNext) return;
    const target = focusNext;
    setFocusNext(null);
    requestAnimationFrame(() => {
      if ('heading' in target) headingRef.current?.focus();
      else
        document
          .querySelector<HTMLElement>(`[data-ob-open="${CSS.escape(target.openButton)}"]`)
          ?.focus();
    });
  }, [focusNext, list.data]);

  const items = list.data?.items ?? [];
  const teamName = (id: string) =>
    options.data?.teams.find((team) => team.id === id)?.name ?? t('unknownTeam');
  const open = openId ? items.find((item) => item.id === openId) : undefined;

  if (list.status === 'failed' && !list.data)
    return (
      <Root className="ob-root">
        <header className="ob-head">
          <h1 tabIndex={-1}>{t('title')}</h1>
        </header>
        <LoadError error={list.error} onRetry={reload} onSignIn={onSignIn} />
      </Root>
    );

  return (
    <Root className="ob-root">
      <header className="ob-head">
        <div className="ob-head-row">
          <h1 tabIndex={-1} ref={headingRef}>
            {open ? open.name : t('title')}
          </h1>
          {open ? null : (
            <Button variant="primary" isDisabled={!options.data} onPress={() => setForm({})}>
              {t('create')}
            </Button>
          )}
        </div>
        <p className="ob-muted">{open ? teamName(open.ownerTeamId) : t('scope')}</p>
      </header>

      {open ? (
        <CampaignDetail
          api={api}
          customers={customers}
          campaign={open}
          options={options.data}
          onBack={() => {
            setFocusNext({ openButton: open.id });
            setOpenId(null);
          }}
          onEdit={() => setForm({ campaign: open })}
          onChanged={(moved) => {
            reload();
            if (moved) setFocusNext({ heading: true });
          }}
        />
      ) : (
        <>
          {list.status === 'failed' ? (
            <LoadError error={list.error} onRetry={reload} onSignIn={onSignIn} />
          ) : null}
          {list.status === 'loading' && !list.data ? <ListSkeleton label={t('loading')} /> : null}
          {list.status === 'ready' && items.length === 0 ? (
            <div className="ob-empty">
              <strong>{t('empty')}</strong>
              <span>{t('emptyHint')}</span>
            </div>
          ) : null}
          {items.length > 0 ? (
            <div className="ob-scroll" data-stale={list.status === 'loading' || undefined}>
              <Table aria-label={t('list')}>
                <TableHeader>
                  <Column isRowHeader>{t('name')}</Column>
                  <Column>{t('team')}</Column>
                  <Column>{t('purposeLabel')}</Column>
                  <Column>{t('statusLabel')}</Column>
                  <Column>{t('progress')}</Column>
                  <Column>{t('action')}</Column>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <Row key={item.id} id={item.id}>
                      <Cell>
                        <span className="ob-wrap">{item.name}</span>
                      </Cell>
                      <Cell>{teamName(item.ownerTeamId)}</Cell>
                      <Cell>{t(`purpose.${item.purpose}`)}</Cell>
                      <Cell>
                        <Badge tone={STATUS_TONE[item.status]}>{t(`status.${item.status}`)}</Badge>
                      </Cell>
                      <Cell>
                        <span className="ob-nowrap">{t('progressValue', progress(item))}</span>
                      </Cell>
                      <Cell>
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t('openItem', { name: item.name })}
                          data-ob-open={item.id}
                          onPress={() => {
                            setOpenId(item.id);
                            setFocusNext({ heading: true });
                          }}
                        >
                          {t('open')}
                        </Button>
                      </Cell>
                    </Row>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}
        </>
      )}

      {form && options.data ? (
        <CampaignFormDialog
          api={api}
          options={options.data}
          campaign={form.campaign}
          onClose={(saved) => {
            setForm(null);
            if (saved) {
              reload();
              if (!form.campaign) {
                setOpenId(saved.id);
                setFocusNext({ heading: true });
              }
            }
          }}
        />
      ) : null}
    </Root>
  );
}

/** how many customers are finished (done, out of attempts or not allowed) out of all */
const progress = (item: Campaign) => ({
  finished: item.counts.DONE + item.counts.EXHAUSTED + item.counts.SUPPRESSED,
  total: total(item),
});

function ListSkeleton({ label }: { label: string }) {
  return (
    <div className="ob-skeleton" role="status" aria-label={label}>
      {[0, 1, 2, 3].map((index) => (
        <span key={index} className="ob-skeleton-row" />
      ))}
    </div>
  );
}

function LoadError({
  error,
  onRetry,
  onSignIn,
}: {
  error: unknown;
  onRetry(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('outbound');
  const key = outboundErrorKey(error);
  const status = error instanceof OutboundApiError ? error.status : 500;
  return (
    <section role="alert" className="ob-alert">
      <p>{t(`errors.${key}`)}</p>
      {status === 401 && onSignIn ? <Button onPress={onSignIn}>{t('signIn')}</Button> : null}
      {status !== 403 ? <Button onPress={onRetry}>{t('retry')}</Button> : null}
    </section>
  );
}

function CampaignDetail({
  api,
  customers,
  campaign,
  options,
  onBack,
  onEdit,
  onChanged,
}: {
  api: OutboundApi;
  customers: OutboundCustomerSearch;
  campaign: Campaign;
  options?: CampaignOptions;
  onBack(): void;
  onEdit(): void;
  /** `moved`: the status changed (or failed to), so the buttons that had focus are replaced */
  onChanged(moved?: boolean): void;
}) {
  const { t } = useTranslation('outbound');
  const { locale } = useLocale();
  const [filter, setFilter] = useState<RecordStatus | 'ALL'>('ALL');
  const [records, reloadRecords] = useLoad(
    () => api.records(campaign.id, filter === 'ALL' ? undefined : filter),
    `records:${campaign.id}:${filter}:${campaign.version}`,
  );
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<CampaignStatus | null>(null);
  const [finishing, setFinishing] = useState(false);
  const queueName =
    options?.teams.flatMap((team) => team.queues).find((queue) => queue.id === campaign.queueId)
      ?.name ?? '—';
  const days = campaign.windowDays.map((day) => t(`day.${dayKey(day)}`)).join(' ');

  const move = async (status: CampaignStatus) => {
    setMoving(status);
    try {
      await api.setStatus(campaign.id, { status, expectedVersion: campaign.version });
      toastQueue.add(
        {
          title: t('statusToast', { name: campaign.name, status: t(`status.${status}`) }),
          tone: 'success',
        },
        { timeout: TOAST_MS },
      );
    } catch (error) {
      toastQueue.add({ title: t(`errors.${outboundErrorKey(error)}`), tone: 'critical' });
    } finally {
      setMoving(null);
      onChanged(true);
    }
  };

  const items = records.data?.items ?? [];
  const shownTotal = filter === 'ALL' ? total(campaign) : campaign.counts[filter];
  return (
    <>
      <div className="ob-toolbar">
        <Button variant="ghost" onPress={onBack}>
          {t('back')}
        </Button>
        <Badge tone={STATUS_TONE[campaign.status]}>{t(`status.${campaign.status}`)}</Badge>
        <span className="ob-spacer" />
        {nextStatuses(campaign.status).map((status) => (
          <Button
            key={status}
            variant={status === 'RUNNING' ? 'primary' : 'secondary'}
            isDisabled={moving !== null}
            onPress={() => (status === 'COMPLETED' ? setFinishing(true) : void move(status))}
          >
            {t(`move.${status}`)}
          </Button>
        ))}
        {editable(campaign.status) ? (
          <Button variant="secondary" onPress={onEdit}>
            {t('edit')}
          </Button>
        ) : null}
        {campaign.status !== 'COMPLETED' ? (
          <Button variant="secondary" onPress={() => setAdding(true)}>
            {t('add.open')}
          </Button>
        ) : null}
      </div>

      <dl className="ob-facts">
        <div>
          <dt>{t('purposeLabel')}</dt>
          <dd>{t(`purpose.${campaign.purpose}`)}</dd>
        </div>
        <div>
          <dt>{t('queue')}</dt>
          <dd>{queueName}</dd>
        </div>
        <div>
          <dt>{t('window')}</dt>
          <dd>
            {t('windowValue', {
              days,
              from: campaign.windowFrom,
              to: campaign.windowTo,
              zone: campaign.timezone,
            })}
          </dd>
        </div>
        <div>
          <dt>{t('attempts')}</dt>
          <dd>{t('attemptsValue', { max: campaign.maxAttempts, gap: campaign.minGapMinutes })}</dd>
        </div>
      </dl>

      <section className="ob-section" aria-labelledby="ob-records-title">
        <div className="ob-head-row">
          <h2 id="ob-records-title">{t('records.title')}</h2>
          <Select
            className="ob-filter"
            label={t('records.filter')}
            selectedKey={filter}
            onSelectionChange={(key) => setFilter(key as RecordStatus | 'ALL')}
            options={[
              { id: 'ALL', label: t('records.all', { count: total(campaign) }) },
              ...RECORD_STATUSES.map((status) => ({
                id: status,
                label: t('records.statusCount', {
                  status: t(`recordStatus.${status}`),
                  count: campaign.counts[status],
                }),
              })),
            ]}
          />
        </div>
        {records.status === 'failed' ? (
          <LoadError error={records.error} onRetry={reloadRecords} />
        ) : null}
        {records.status === 'loading' && !records.data ? (
          <ListSkeleton label={t('loading')} />
        ) : null}
        {records.status === 'ready' && items.length === 0 ? (
          <div className="ob-empty">
            <strong>{filter === 'ALL' ? t('records.empty') : t('records.emptyFilter')}</strong>
            {filter === 'ALL' && campaign.status !== 'COMPLETED' ? (
              <span>{t('records.emptyHint')}</span>
            ) : null}
          </div>
        ) : null}
        {items.length > 0 ? (
          <div className="ob-scroll" data-stale={records.status === 'loading' || undefined}>
            <Table aria-label={t('records.title')}>
              <TableHeader>
                <Column isRowHeader>{t('records.customer')}</Column>
                <Column>{t('statusLabel')}</Column>
                <Column>{t('records.attempts')}</Column>
                <Column>{t('records.next')}</Column>
                <Column>{t('records.last')}</Column>
              </TableHeader>
              <TableBody>
                {items.map((item) => (
                  <Row key={item.id} id={item.id}>
                    <Cell>
                      <span className="ob-wrap">
                        {item.customerVisible
                          ? (item.contactName ?? t('records.noName'))
                          : t('records.hidden')}
                      </span>
                    </Cell>
                    <Cell>
                      <Badge tone={RECORD_TONE[item.status]}>
                        {t(`recordStatus.${item.status}`)}
                      </Badge>
                    </Cell>
                    <Cell>
                      {t('records.attemptsValue', {
                        count: item.attempts,
                        max: campaign.maxAttempts,
                      })}
                    </Cell>
                    <Cell>
                      <span className="ob-nowrap">
                        {item.status === 'READY' && item.nextAttemptAt
                          ? new Date(item.nextAttemptAt).toLocaleString(locale, {
                              day: 'numeric',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : '—'}
                      </span>
                    </Cell>
                    <Cell>
                      <span className="ob-wrap">
                        <LastReason code={item.lastReasonCode} />
                      </span>
                    </Cell>
                  </Row>
                ))}
              </TableBody>
            </Table>
            {items.length < shownTotal ? (
              <p className="ob-muted" role="note">
                {t('records.partial', { shown: items.length, total: shownTotal })}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>
      {finishing ? (
        <Dialog
          isOpen
          role="alertdialog"
          describedBy="ob-finish-what"
          onOpenChange={(isOpen) => (isOpen ? undefined : setFinishing(false))}
          title={t('finish.title', { name: campaign.name })}
          footer={(close) => (
            <>
              <Button variant="secondary" onPress={close}>
                {t('finish.keep')}
              </Button>
              <Button
                variant="danger"
                isDisabled={moving !== null}
                onPress={() => {
                  setFinishing(false);
                  void move('COMPLETED');
                }}
              >
                {t('finish.confirm')}
              </Button>
            </>
          )}
        >
          <p id="ob-finish-what">
            {t('finish.what', {
              waiting: campaign.counts.READY + campaign.counts.HELD,
            })}
          </p>
        </Dialog>
      ) : null}

      {adding ? (
        <AddCustomersDialog
          api={api}
          customers={customers}
          campaign={campaign}
          limit={options?.limits.addMax ?? 500}
          onClose={(added) => {
            setAdding(false);
            if (added) {
              onChanged();
              reloadRecords();
            }
          }}
        />
      ) : null}
    </>
  );
}

const dayKey = (day: number) => Math.min(7, Math.max(1, day)) as (typeof DAYS)[number];

const total = (campaign: Campaign) =>
  Object.values(campaign.counts).reduce((sum, value) => sum + value, 0);

const SKIP_CODES = ['NOT_NOW', 'WRONG_TIME', 'NEEDS_INFO', 'OTHER'] as const;
type SkipCode = (typeof SKIP_CODES)[number];
const isSkip = (code: string): code is SkipCode => (SKIP_CODES as readonly string[]).includes(code);

/** why a record came back last time: a skip reason, an unanswered call, or a Governance code */
function LastReason({ code }: { code: string | null }) {
  const { t } = useTranslation('outbound');
  if (!code) return <>—</>;
  if (isSkip(code)) return <>{t('records.skipped', { reason: t(`skip.${code}`) })}</>;
  if (code === 'NOT_CONNECTED') return <>{t('records.notConnected')}</>;
  if (code === 'DIAL_UNCONFIRMED') return <>{t('records.dialUnconfirmed')}</>;
  if (code.startsWith('CONSENT_')) return <>{t('records.governanceConsent')}</>;
  if (code.startsWith('IDENTITY_')) return <>{t('records.governanceIdentity')}</>;
  return <>{t('records.governanceOther')}</>;
}

function CampaignFormDialog({
  api,
  options,
  campaign,
  onClose,
}: {
  api: OutboundApi;
  options: CampaignOptions;
  campaign?: Campaign;
  onClose(saved?: Campaign): void;
}) {
  const { t } = useTranslation('outbound');
  const onlyTeam = options.teams.length === 1 ? options.teams[0]!.id : '';
  const [form, setForm] = useState<CampaignForm>(() =>
    campaign
      ? {
          name: campaign.name,
          ownerTeamId: campaign.ownerTeamId,
          queueId: campaign.queueId,
          purpose: campaign.purpose,
          windowDays: campaign.windowDays,
          windowFrom: campaign.windowFrom,
          windowTo: campaign.windowTo,
          timezone: campaign.timezone,
          maxAttempts: String(campaign.maxAttempts),
          minGapMinutes: String(campaign.minGapMinutes),
        }
      : { ...DEFAULT_FORM, ownerTeamId: onlyTeam },
  );
  const [invalid, setInvalid] = useState<FormField[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  // a field the Supervisor changes is no longer marked; the next save checks everything again
  const set = <K extends keyof CampaignForm>(key: K, value: CampaignForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    const field = (key === 'windowFrom' ? 'windowTo' : key) as FormField;
    setInvalid((current) => current.filter((item) => item !== field));
  };
  const team = options.teams.find((item) => item.id === form.ownerTeamId);
  const queues = team?.queues ?? [];
  const bad = (field: FormField) => invalid.includes(field);

  const save = async () => {
    const read = readForm(form, options.limits.nameMax);
    if (!read.ok) {
      setInvalid(read.fields);
      // the first field to fix gets focus (inputs, select buttons and day boxes mark themselves invalid)
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(
            '.ob-form input[aria-invalid="true"], .ob-form [data-invalid] button, .ob-days[data-invalid] input',
          )
          ?.focus(),
      );
      return;
    }
    setInvalid([]);
    setSaving(true);
    setError(undefined);
    try {
      const { ownerTeamId, ...settings } = read.settings;
      const saved = campaign
        ? await api.update(campaign.id, { ...settings, expectedVersion: campaign.version })
        : await api.create({ ...settings, ownerTeamId });
      toastQueue.add(
        {
          title: campaign
            ? t('form.savedToast', { name: saved.name })
            : t('form.createdToast', { name: saved.name }),
          tone: 'success',
        },
        { timeout: TOAST_MS },
      );
      onClose(saved);
    } catch (failure) {
      setSaving(false);
      setError(t(`errors.${outboundErrorKey(failure)}`));
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => (isOpen ? undefined : onClose())}
      title={campaign ? t('form.editTitle', { name: campaign.name }) : t('form.createTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving} onPress={() => void save()}>
            {campaign ? t('form.save') : t('form.create')}
          </Button>
        </>
      )}
    >
      <form
        className="ob-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <TextField
          label={t('form.name')}
          value={form.name}
          maxLength={options.limits.nameMax}
          isRequired
          isInvalid={bad('name')}
          errorMessage={t('form.nameError', { max: options.limits.nameMax })}
          onChange={(value) => set('name', value)}
        />
        <Select
          label={t('team')}
          options={options.teams.map((item) => ({ id: item.id, label: item.name }))}
          selectedKey={form.ownerTeamId || null}
          isDisabled={Boolean(campaign) || options.teams.length === 1}
          isInvalid={bad('ownerTeamId')}
          errorMessage={t('form.teamError')}
          onSelectionChange={(key) => {
            setForm((current) => ({ ...current, ownerTeamId: String(key), queueId: '' }));
            setInvalid((current) => current.filter((item) => item !== 'ownerTeamId'));
          }}
        />
        <Select
          label={t('queue')}
          description={team && queues.length === 0 ? t('form.noQueue') : t('form.queueHelp')}
          options={queues.map((item) => ({ id: item.id, label: item.name }))}
          selectedKey={form.queueId || null}
          isDisabled={!team || queues.length === 0}
          isInvalid={bad('queueId')}
          errorMessage={t('form.queueError')}
          onSelectionChange={(key) => set('queueId', String(key))}
        />
        <Select
          label={t('purposeLabel')}
          description={t('form.purposeHelp')}
          options={PURPOSES.map((purpose) => ({ id: purpose, label: t(`purpose.${purpose}`) }))}
          selectedKey={form.purpose}
          onSelectionChange={(key) => set('purpose', key as Purpose)}
        />
        <fieldset
          className="ob-days"
          data-invalid={bad('windowDays') || undefined}
          aria-describedby={bad('windowDays') ? 'ob-days-error' : undefined}
        >
          <legend>{t('form.days')}</legend>
          <div className="ob-days-row">
            {DAYS.map((day) => (
              <Checkbox
                key={day}
                isSelected={form.windowDays.includes(day)}
                onChange={(selected) =>
                  set(
                    'windowDays',
                    selected
                      ? [...form.windowDays, day]
                      : form.windowDays.filter((value) => value !== day),
                  )
                }
              >
                {t(`day.${day}`)}
              </Checkbox>
            ))}
          </div>
          {bad('windowDays') ? (
            <p id="ob-days-error" className="ob-error">
              {t('form.daysError')}
            </p>
          ) : null}
        </fieldset>
        <div className="ob-pair">
          <TextField
            label={t('form.from')}
            type="time"
            value={form.windowFrom}
            onChange={(value) => set('windowFrom', value)}
          />
          <TextField
            label={t('form.to')}
            type="time"
            value={form.windowTo}
            isInvalid={bad('windowTo')}
            errorMessage={t('form.toError')}
            onChange={(value) => set('windowTo', value)}
          />
        </div>
        <p className="ob-muted">{t('form.zone', { zone: form.timezone })}</p>
        <div className="ob-pair">
          <TextField
            label={t('form.maxAttempts')}
            inputMode="numeric"
            value={form.maxAttempts}
            description={t('form.maxAttemptsHelp')}
            isInvalid={bad('maxAttempts')}
            errorMessage={t('form.maxAttemptsError')}
            onChange={(value) => set('maxAttempts', value)}
          />
          <TextField
            label={t('form.gap')}
            inputMode="numeric"
            value={form.minGapMinutes}
            description={t('form.gapHelp')}
            isInvalid={bad('minGapMinutes')}
            errorMessage={t('form.gapError')}
            onChange={(value) => set('minGapMinutes', value)}
          />
        </div>
        {error ? (
          <p role="alert" className="ob-error">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

function AddCustomersDialog({
  api,
  customers,
  campaign,
  limit,
  onClose,
}: {
  api: OutboundApi;
  customers: OutboundCustomerSearch;
  campaign: Campaign;
  limit: number;
  onClose(added: boolean): void;
}) {
  const { t } = useTranslation('outbound');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<OutboundCustomer[] | null>(null);
  const [more, setMore] = useState<{
    cursor: string;
    type: 'NAME' | 'DIRECTORY';
    query?: string;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState<Map<string, string>>(new Map());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const search = async (next?: typeof more) => {
    const text = query.trim();
    const input =
      next ?? (text ? { type: 'NAME' as const, query: text } : { type: 'DIRECTORY' as const });
    setSearching(true);
    setError(undefined);
    try {
      const page = await customers.search({
        type: input.type,
        ...(input.query ? { query: input.query } : {}),
        ...(next ? { cursor: next.cursor } : {}),
      });
      setFound((current) => (next ? [...(current ?? []), ...page.items] : page.items));
      setMore(
        page.nextCursor
          ? {
              cursor: page.nextCursor,
              type: input.type,
              ...(input.query ? { query: input.query } : {}),
            }
          : null,
      );
    } catch {
      setError(t('add.searchFailed'));
    } finally {
      setSearching(false);
    }
  };

  const toggle = (item: OutboundCustomer, selected: boolean) =>
    setPicked((current) => {
      const next = new Map(current);
      if (selected) next.set(item.contactId, item.displayName ?? t('records.noName'));
      else next.delete(item.contactId);
      return next;
    });

  const save = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const result = await api.addContacts(campaign.id, [...picked.keys()]);
      toastQueue.add(
        {
          title: result.alreadyIn
            ? t('add.addedSomeToast', { added: result.added, already: result.alreadyIn })
            : t('add.addedToast', { count: result.added }),
          tone: 'success',
        },
        { timeout: TOAST_MS },
      );
      onClose(true);
    } catch (failure) {
      setSaving(false);
      setError(t(`errors.${outboundErrorKey(failure)}`));
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => (isOpen ? undefined : onClose(false))}
      title={t('add.title', { name: campaign.name })}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            isDisabled={saving || picked.size === 0}
            onPress={() => void save()}
          >
            {t('add.confirm', { count: picked.size })}
          </Button>
        </>
      )}
    >
      <div className="ob-form">
        <p className="ob-muted">{t('add.help', { limit })}</p>
        <form
          className="ob-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            void search(null);
          }}
        >
          <SearchField
            label={t('add.search')}
            value={query}
            onChange={setQuery}
            onSubmit={() => void search(null)}
          />
          <Button type="submit" isDisabled={searching}>
            {t('add.searchButton')}
          </Button>
        </form>
        {found === null ? null : found.length === 0 ? (
          <p className="ob-muted">{t('add.none')}</p>
        ) : (
          <ul className="ob-found" aria-label={t('add.results')}>
            {found.map((item) => (
              <li key={item.contactId}>
                <Checkbox
                  isSelected={picked.has(item.contactId)}
                  isDisabled={!picked.has(item.contactId) && picked.size >= limit}
                  onChange={(selected) => toggle(item, selected)}
                >
                  <span className="ob-wrap">
                    {item.displayName ?? t('records.noName')}
                    {item.company ? <span className="ob-muted"> · {item.company}</span> : null}
                  </span>
                </Checkbox>
              </li>
            ))}
          </ul>
        )}
        {more ? (
          <Button variant="secondary" isDisabled={searching} onPress={() => void search(more)}>
            {t('add.more')}
          </Button>
        ) : null}
        <p className="ob-muted" role="status">
          {t('add.picked', { count: picked.size })}
        </p>
        {error ? (
          <p role="alert" className="ob-error">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
