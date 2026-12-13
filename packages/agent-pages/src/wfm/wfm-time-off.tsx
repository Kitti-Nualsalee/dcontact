/**
 * #1080 "Time-off requests" for the team's Supervisor or an Admin: the requests they may decide, what approving
 * would leave empty (published shifts, colleagues already off), and approve or reject with an optional note.
 * Who may decide is checked by the API on every request; this page shows what it answers.
 */
import { useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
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
  useInShell,
} from '@d-contact/ui-react';
import {
  WfmApiError,
  type TimeOffDecisionItem,
  type TimeOffStatus,
  type TimeOffType,
  type WfmApi,
} from './api.js';
import { ListSkeleton, LoadAlert, useLoad } from './common.js';
import { wfmErrorKey } from './model.js';
import './wfm.css';

interface Props {
  api: WfmApi;
  onSignIn?: () => void;
}

type Filter = TimeOffStatus | 'ALL';
const FILTERS: Filter[] = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL'];
const TONE = {
  PENDING: 'attention',
  APPROVED: 'success',
  REJECTED: 'critical',
  CANCELLED: 'neutral',
} as const;
const BUILT_IN = ['ANNUAL', 'SICK', 'PERSONAL', 'UNPAID'] as const;
const TOAST_MS = 5000;

export function WfmTimeOffPage({ api, onSignIn }: Props) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  // #1185 U5: inside a shell the page is part of its main landmark
  const Root = useInShell() ? 'div' : 'main';
  const [filter, setFilter] = useState<Filter>('PENDING');
  const [requests, reload] = useLoad(() => api.timeOffRequests(filter), `time-off:${filter}`);
  const [types] = useLoad(() => api.timeOffTypes(), 'time-off-types');
  const [deciding, setDeciding] = useState<{
    item: TimeOffDecisionItem;
    decision: 'approve' | 'reject';
  } | null>(null);

  const typeName = (code: string) => {
    const type = types.data?.items.find((item: TimeOffType) => item.code === code);
    if (type?.builtIn && (BUILT_IN as readonly string[]).includes(code))
      return t(`timeOff.types.${code as (typeof BUILT_IN)[number]}`);
    return type?.name ?? code;
  };
  const day = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  const when = (item: TimeOffDecisionItem) =>
    item.startLocal && item.endLocal
      ? t('timeOff.whenPart', {
          day: day(item.startDate),
          from: item.startLocal,
          to: item.endLocal,
        })
      : item.startDate === item.endDate
        ? day(item.startDate)
        : t('timeOff.whenRange', { from: day(item.startDate), to: day(item.endDate) });
  const impactText = (item: TimeOffDecisionItem) =>
    [
      item.impact.publishedShifts.length
        ? t('timeOff.impactShifts', { count: item.impact.publishedShifts.length })
        : t('timeOff.impactNoShifts'),
      ...(item.impact.teamAlsoOff
        ? [t('timeOff.impactTeam', { count: item.impact.teamAlsoOff })]
        : []),
    ].join(' · ');

  const forbidden =
    requests.status === 'failed' &&
    requests.error instanceof WfmApiError &&
    requests.error.status === 403;
  const items = requests.data?.items ?? [];
  return (
    <Root className="wfm-root">
      <header className="wfm-head">
        <h1 tabIndex={-1}>{t('timeOff.title')}</h1>
        <p className="wfm-muted">{t('timeOff.scope')}</p>
      </header>
      {forbidden ? (
        <LoadAlert error={requests.error} onRetry={reload} onSignIn={onSignIn} />
      ) : (
        <>
          <div className="wfm-toolbar">
            <Select
              className="wfm-filter-select"
              label={t('timeOff.filter')}
              options={FILTERS.map((status) => ({
                id: status,
                label: t(`timeOff.status.${status}`),
              }))}
              selectedKey={filter}
              onSelectionChange={(key) => setFilter(key as Filter)}
            />
          </div>
          {requests.status === 'failed' ? (
            <LoadAlert error={requests.error} onRetry={reload} onSignIn={onSignIn} />
          ) : null}
          {requests.status === 'loading' && !requests.data ? (
            <ListSkeleton label={t('loading')} />
          ) : null}
          {requests.status === 'ready' && items.length === 0 ? (
            <p className="wfm-empty">
              {filter === 'PENDING' ? t('timeOff.emptyPending') : t('timeOff.empty')}
            </p>
          ) : null}
          {items.length > 0 ? (
            <div className="wfm-scroll" data-stale={requests.status === 'loading' || undefined}>
              <Table aria-label={t('timeOff.list')}>
                <TableHeader>
                  <Column isRowHeader>{t('timeOff.person')}</Column>
                  <Column>{t('timeOff.when')}</Column>
                  <Column>{t('timeOff.type')}</Column>
                  <Column>{t('timeOff.impact')}</Column>
                  <Column>{t('timeOff.statusLabel')}</Column>
                  <Column>{t('setup.action')}</Column>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <Row key={item.id} id={item.id}>
                      <Cell>
                        <span className="wfm-wrap">{item.userName}</span>
                      </Cell>
                      <Cell>
                        <span className="wfm-nowrap">{when(item)}</span>
                        {item.note ? (
                          <span className="wfm-muted wfm-wrap wfm-block">{item.note}</span>
                        ) : null}
                      </Cell>
                      <Cell>
                        <span className="wfm-nowrap">{typeName(item.typeCode)}</span>
                      </Cell>
                      <Cell>
                        <span
                          className="wfm-wrap"
                          data-impact={item.impact.publishedShifts.length > 0 || undefined}
                        >
                          {impactText(item)}
                        </span>
                      </Cell>
                      <Cell>
                        <Badge tone={TONE[item.status]}>{t(`timeOff.status.${item.status}`)}</Badge>
                        {item.decidedByName ? (
                          <span className="wfm-muted wfm-block">
                            {t('timeOff.decidedBy', { name: item.decidedByName })}
                          </span>
                        ) : null}
                      </Cell>
                      <Cell>
                        {item.status === 'PENDING' ? (
                          <div className="wfm-chips">
                            <Button
                              size="sm"
                              variant="primary"
                              aria-label={t('timeOff.approveItem', { name: item.userName })}
                              onPress={() => setDeciding({ item, decision: 'approve' })}
                            >
                              {t('timeOff.approve')}
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={t('timeOff.rejectItem', { name: item.userName })}
                              onPress={() => setDeciding({ item, decision: 'reject' })}
                            >
                              {t('timeOff.reject')}
                            </Button>
                          </div>
                        ) : (
                          '—'
                        )}
                      </Cell>
                    </Row>
                  ))}
                </TableBody>
              </Table>
              <p className="wfm-muted">{t('timeOff.count', { count: items.length })}</p>
            </div>
          ) : null}
        </>
      )}
      {deciding ? (
        <DecisionDialog
          api={api}
          item={deciding.item}
          decision={deciding.decision}
          when={when(deciding.item)}
          typeName={typeName(deciding.item.typeCode)}
          onClose={(changed) => {
            setDeciding(null);
            if (changed) reload();
          }}
          onStale={reload}
        />
      ) : null}
    </Root>
  );
}

function DecisionDialog({
  api,
  item,
  decision,
  when,
  typeName,
  onClose,
  onStale,
}: {
  api: WfmApi;
  item: TimeOffDecisionItem;
  decision: 'approve' | 'reject';
  when: string;
  typeName: string;
  onClose(changed: boolean): void;
  onStale(): void;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [stale, setStale] = useState(false);
  const day = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  const save = () => {
    setSaving(true);
    setError(undefined);
    api
      .decideTimeOff(item.id, decision, {
        expectedVersion: item.version,
        ...(note.trim() ? { note: note.trim() } : {}),
      })
      .then(
        () => {
          toastQueue.add(
            {
              title:
                decision === 'approve'
                  ? t('timeOff.approvedToast', { name: item.userName })
                  : t('timeOff.rejectedToast', { name: item.userName }),
              tone: 'success',
            },
            { timeout: TOAST_MS },
          );
          onClose(true);
        },
        (failure: unknown) => {
          setSaving(false);
          const { key } = wfmErrorKey(failure);
          setError(t(`errors.${key}`));
          // the request changed under us: keep the reason on screen, refresh the list behind, allow only closing
          if (key === 'timeOffNotOpen' || key === 'changed') {
            setStale(true);
            onStale();
          }
        },
      );
  };
  return (
    <Dialog
      isOpen
      describedBy="wfm-time-off-what"
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={
        decision === 'approve'
          ? t('timeOff.approveTitle', { name: item.userName })
          : t('timeOff.rejectTitle', { name: item.userName })
      }
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving || stale} onPress={save}>
            {decision === 'approve' ? t('timeOff.approve') : t('timeOff.reject')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <p id="wfm-time-off-what">
          {t('timeOff.what', { name: item.userName, type: typeName, when })}
        </p>
        {decision === 'approve' && item.impact.publishedShifts.length ? (
          <div className="wfm-impact" role="note">
            <p>{t('timeOff.impactWarning', { count: item.impact.publishedShifts.length })}</p>
            <ul>
              {item.impact.publishedShifts.map((shift) => (
                <li key={`${shift.dateLocal}-${shift.siteName}-${shift.templateCode}`}>
                  {t('timeOff.impactShift', {
                    date: day(shift.dateLocal),
                    site: shift.siteName,
                    code: shift.templateCode,
                  })}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {decision === 'approve' && item.impact.teamAlsoOff ? (
          <p className="wfm-muted">{t('timeOff.impactTeam', { count: item.impact.teamAlsoOff })}</p>
        ) : null}
        <TextField
          label={t('timeOff.decisionNote')}
          value={note}
          maxLength={500}
          onChange={setNote}
        />
        {error ? (
          <p role="alert" className="wfm-error">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
