/**
 * #1202 "Planning groups" tab of the shift setup: the people and queues that are staffed together, their
 * colour, shrinkage, chat concurrency and opening hours. A group is switched off, never deleted.
 */
import { useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Checkbox,
  Column,
  Dialog,
  Row,
  Select,
  Switch,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import {
  WfmApiError,
  type CatalogEntry,
  type GroupMember,
  type GroupMemberRole,
  type PlanningGroup,
  type Site,
  type WfmApi,
} from '@d-contact/agent-pages/wfm/model';
import {
  ListFrame,
  ListSkeleton,
  LoadAlert,
  numberOf,
  useFormError,
  useLoad,
} from '@d-contact/agent-pages/wfm';
import {
  hoursDraft,
  hoursPayload,
  isHexColor,
  wfmErrorKey,
  type HoursDraftRow,
} from '@d-contact/agent-pages/wfm/model';
import '@d-contact/agent-pages/wfm.css';

/** the work colour of the design tokens (`--dc-activity-work`), the starting point for a new group */
const DEFAULT_GROUP_COLOR = '#0f766e';
const TOAST_MS = 5000;
const saved = (title: string) => toastQueue.add({ title, tone: 'success' }, { timeout: TOAST_MS });
const failed = (message: string) =>
  toastQueue.add({ title: message, tone: 'critical' }, { timeout: TOAST_MS });

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function PlanningGroupsTab({
  api,
  sites,
  onSignIn,
}: {
  api: WfmApi;
  sites: Site[];
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const [state, reload] = useLoad(() => api.planningGroups(), 'planning-groups');
  const [editing, setEditing] = useState<PlanningGroup | 'new' | null>(null);
  const [managedId, setManagedId] = useState<string | null>(null);
  const managed = state.data?.items.find((item) => item.id === managedId) ?? null;
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('setup.groups.hint')}</p>
        <Button variant="primary" onPress={() => setEditing('new')}>
          {t('setup.groups.add')}
        </Button>
      </div>
      <ListFrame
        state={state}
        label={t('setup.groups.list')}
        empty={t('setup.groups.empty')}
        onRetry={reload}
        onSignIn={onSignIn}
      >
        {(items) => (
          <Table aria-label={t('setup.groups.list')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.groups.name')}</Column>
              <Column>{t('setup.groups.site')}</Column>
              <Column>{t('setup.groups.color')}</Column>
              <Column>{t('setup.groups.members')}</Column>
              <Column>{t('setup.groups.queues')}</Column>
              <Column>{t('setup.status')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((group) => (
                <Row key={group.id} id={group.id}>
                  <Cell>
                    <span className="wfm-wrap">{group.name}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">{group.siteName}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-color">
                      <span
                        className="wfm-swatch"
                        style={{ background: group.color }}
                        aria-hidden="true"
                      />
                      <span className="wfm-code">{group.color}</span>
                    </span>
                  </Cell>
                  <Cell>{group.memberCount}</Cell>
                  <Cell>{group.queueIds.length}</Cell>
                  <Cell>
                    <Badge tone={group.isActive ? 'success' : 'neutral'}>
                      {group.isActive ? t('setup.active') : t('setup.inactive')}
                    </Badge>
                  </Cell>
                  <Cell>
                    <span className="wfm-chips">
                      <Button
                        size="sm"
                        aria-label={t('setup.editItem', { name: group.name })}
                        onPress={() => setEditing(group)}
                      >
                        {t('setup.edit')}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t('setup.groups.manageFor', { name: group.name })}
                        onPress={() => setManagedId(group.id)}
                      >
                        {t('setup.groups.manage')}
                      </Button>
                    </span>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing ? (
        <GroupDialog
          api={api}
          group={editing === 'new' ? null : editing}
          sites={sites}
          onClose={(changed) => {
            setEditing(null);
            if (changed) reload();
          }}
        />
      ) : null}
      {managed ? (
        <ManageDialog
          api={api}
          group={managed}
          onChanged={reload}
          onClose={() => setManagedId(null)}
        />
      ) : null}
    </>
  );
}

// ───────────────────────────── create and edit ─────────────────────────────

const GROUP_FIELDS = ['siteId', 'name', 'color', 'defaultShrinkagePct', 'chatConcurrency'] as const;

function GroupDialog({
  api,
  group,
  sites,
  onClose,
}: {
  api: WfmApi;
  group: PlanningGroup | null;
  sites: Site[];
  onClose(changed: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const activeSites = sites.filter((site) => site.isActive);
  const [siteId, setSiteId] = useState(group?.siteId ?? activeSites[0]?.id ?? '');
  const [name, setName] = useState(group?.name ?? '');
  const [color, setColor] = useState(group?.color ?? DEFAULT_GROUP_COLOR);
  const [shrinkage, setShrinkage] = useState(String(group?.defaultShrinkagePct ?? 0));
  const [concurrency, setConcurrency] = useState(String(group?.chatConcurrency ?? 1));
  const [isActive, setIsActive] = useState(group?.isActive ?? true);
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  const colorText = color.trim().toLowerCase();
  const colorInvalid = !isHexColor(colorText);
  const save = () => {
    form.clear();
    const shrink = numberOf(shrinkage);
    const chat = numberOf(concurrency);
    if (colorInvalid) return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'color'));
    if (shrink === undefined || !Number.isInteger(shrink) || shrink > 90)
      return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'defaultShrinkagePct'));
    if (chat === undefined || !Number.isInteger(chat) || chat < 1 || chat > 20)
      return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'chatConcurrency'));
    setSaving(true);
    const shape = {
      name: name.trim(),
      color: colorText,
      defaultShrinkagePct: shrink,
      chatConcurrency: chat,
    };
    const request = group
      ? api.updatePlanningGroup(group.id, { expectedVersion: group.version, ...shape, isActive })
      : api.createPlanningGroup({ siteId, ...shape });
    request.then(
      (result) => {
        saved(t('setup.groups.saved', { name: result.name }));
        onClose(true);
      },
      (failure: unknown) => {
        setSaving(false);
        form.fail(failure);
      },
    );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={group ? t('setup.groups.editTitle', { name: group.name }) : t('setup.groups.addTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving || !name.trim() || !siteId} onPress={save}>
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        {group ? (
          <p className="wfm-muted">
            {t('setup.groups.site')}: {group.siteName} ({group.timezone})
          </p>
        ) : (
          <Select
            label={t('setup.groups.site')}
            options={activeSites.map((site) => ({ id: site.id, label: site.name }))}
            selectedKey={siteId}
            isInvalid={!!form.on('siteId')}
            errorMessage={form.on('siteId')}
            onSelectionChange={(key) => setSiteId(String(key))}
          />
        )}
        <TextField
          label={t('setup.groups.name')}
          value={name}
          maxLength={80}
          isRequired
          isInvalid={!!form.on('name')}
          errorMessage={form.on('name')}
          onChange={setName}
        />
        <div className="wfm-color-field">
          <TextField
            label={t('setup.groups.color')}
            description={t('setup.groups.colorHint')}
            value={color}
            maxLength={7}
            isInvalid={!!form.on('color')}
            errorMessage={form.on('color')}
            onChange={setColor}
          />
          <span
            className="wfm-swatch wfm-swatch-lg"
            style={colorInvalid ? undefined : { background: colorText }}
            aria-hidden="true"
          />
        </div>
        <div className="wfm-form-grid">
          <TextField
            label={t('setup.groups.shrinkage')}
            description={t('setup.groups.shrinkageHint')}
            inputMode="numeric"
            value={shrinkage}
            isInvalid={!!form.on('defaultShrinkagePct')}
            errorMessage={form.on('defaultShrinkagePct')}
            onChange={setShrinkage}
          />
          <TextField
            label={t('setup.groups.concurrency')}
            description={t('setup.groups.concurrencyHint')}
            inputMode="numeric"
            value={concurrency}
            isInvalid={!!form.on('chatConcurrency')}
            errorMessage={form.on('chatConcurrency')}
            onChange={setConcurrency}
          />
        </div>
        {group ? (
          <Switch isSelected={isActive} onChange={setIsActive}>
            {t('setup.groups.activeLabel')}
          </Switch>
        ) : null}
        {form.banner(GROUP_FIELDS) ? (
          <p role="alert" className="wfm-error">
            {form.banner(GROUP_FIELDS)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── members, queues, opening hours ─────────────────────────────

function ManageDialog({
  api,
  group,
  onChanged,
  onClose,
}: {
  api: WfmApi;
  group: PlanningGroup;
  onChanged(): void;
  onClose(): void;
}) {
  const { t } = useTranslation('wfm');
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t('setup.groups.manageTitle', { name: group.name })}
      className="wfm-dialog-wide"
      footer={(close) => <Button onPress={close}>{t('setup.groups.done')}</Button>}
    >
      <div className="wfm-form">
        <MembersSection api={api} group={group} onChanged={onChanged} />
        <QueuesSection api={api} group={group} onChanged={onChanged} />
        <HoursSection api={api} group={group} onChanged={onChanged} />
      </div>
    </Dialog>
  );
}

function MembersSection({
  api,
  group,
  onChanged,
}: {
  api: WfmApi;
  group: PlanningGroup;
  onChanged(): void;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const day = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const [members, reloadMembers] = useLoad(() => api.groupMembers(group.id), `members:${group.id}`);
  const [agents] = useLoad(() => api.agents(), 'group-agents');
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState<GroupMemberRole>('PRIMARY');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  const items = members.data?.items ?? [];
  const add = () => {
    form.clear();
    setSaving(true);
    api
      .addGroupMember(group.id, {
        userId,
        role,
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
      })
      .then(
        () => {
          setSaving(false);
          setUserId('');
          setStartDate('');
          setEndDate('');
          saved(t('setup.groups.memberAdded'));
          reloadMembers();
          onChanged();
        },
        (failure: unknown) => {
          setSaving(false);
          form.fail(failure);
        },
      );
  };
  const end = (member: GroupMember, endOn: string | null) => {
    api.endGroupMember(group.id, member.id, endOn).then(
      () => {
        saved(t('setup.groups.memberEnded', { name: member.userName }));
        reloadMembers();
        onChanged();
      },
      (failure: unknown) => failed(t(`errors.${wfmErrorKey(failure).key}`)),
    );
  };
  return (
    <fieldset className="wfm-fieldset">
      <legend>{t('setup.groups.membersTitle')}</legend>
      {members.status === 'failed' ? (
        <LoadAlert error={members.error} onRetry={reloadMembers} />
      ) : null}
      {members.status === 'loading' && !members.data ? (
        <ListSkeleton label={t('loading')} rows={2} />
      ) : null}
      {members.status === 'ready' && items.length === 0 ? (
        <p className="wfm-muted">{t('setup.groups.membersEmpty')}</p>
      ) : null}
      {items.length ? (
        <div className="wfm-scroll">
          <Table aria-label={t('setup.groups.membersTitle')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.groups.person')}</Column>
              <Column>{t('setup.groups.role')}</Column>
              <Column>{t('setup.groups.from')}</Column>
              <Column>{t('setup.groups.until')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((member) => (
                <Row key={member.id} id={member.id}>
                  <Cell>
                    <span className="wfm-wrap">{member.userName}</span>
                  </Cell>
                  <Cell>{t(`setup.groups.roles.${member.role}`)}</Cell>
                  <Cell>
                    <span className="wfm-nowrap">{day(member.startDate)}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-nowrap">{member.endDate ? day(member.endDate) : '—'}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-chips">
                      {member.endDate === null || member.endDate > todayLocal() ? (
                        <Button
                          size="sm"
                          aria-label={t('setup.groups.endFor', { name: member.userName })}
                          onPress={() => end(member, todayLocal())}
                        >
                          {t('setup.groups.endToday')}
                        </Button>
                      ) : null}
                      {member.endDate !== null ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t('setup.groups.clearEndFor', { name: member.userName })}
                          onPress={() => end(member, null)}
                        >
                          {t('setup.groups.clearEnd')}
                        </Button>
                      ) : null}
                    </span>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
      <form
        className="wfm-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (userId) add();
        }}
      >
        <h3 className="wfm-subhead">{t('setup.groups.addMember')}</h3>
        <div className="wfm-form-grid">
          <Select
            label={t('setup.groups.person')}
            options={(agents.data?.items ?? []).map((agent) => ({
              id: agent.userId,
              label: agent.displayName,
            }))}
            selectedKey={userId || null}
            isInvalid={!!form.on('userId')}
            errorMessage={form.on('userId')}
            onSelectionChange={(key) => setUserId(String(key))}
          />
          <Select
            label={t('setup.groups.role')}
            description={t('setup.groups.roleHint')}
            options={(['PRIMARY', 'SECONDARY'] as const).map((value) => ({
              id: value,
              label: t(`setup.groups.roles.${value}`),
            }))}
            selectedKey={role}
            onSelectionChange={(key) => setRole(String(key) as GroupMemberRole)}
          />
          <TextField
            label={t('setup.groups.from')}
            description={t('setup.groups.fromHint')}
            type="date"
            value={startDate}
            isInvalid={!!form.on('startDate')}
            errorMessage={form.on('startDate')}
            onChange={setStartDate}
          />
          <TextField
            label={t('setup.groups.until')}
            description={t('setup.groups.untilHint')}
            type="date"
            value={endDate}
            isInvalid={!!form.on('endDate')}
            errorMessage={form.on('endDate')}
            onChange={setEndDate}
          />
        </div>
        {form.banner(['userId', 'role', 'startDate', 'endDate']) ? (
          <p role="alert" className="wfm-error">
            {form.banner(['userId', 'role', 'startDate', 'endDate'])}
          </p>
        ) : null}
        <div>
          <Button type="submit" variant="secondary" isDisabled={saving || !userId}>
            {t('setup.groups.addMemberAction')}
          </Button>
        </div>
      </form>
    </fieldset>
  );
}

function QueuesSection({
  api,
  group,
  onChanged,
}: {
  api: WfmApi;
  group: PlanningGroup;
  onChanged(): void;
}) {
  const { t } = useTranslation('wfm');
  const [catalog, setCatalog] = useState<CatalogEntry[] | 'unavailable' | null>(null);
  const [selected, setSelected] = useState<string[]>(group.queueIds);
  const [typed, setTyped] = useState(group.queueIds.join(', '));
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  useEffect(() => {
    let active = true;
    api.catalogQueues().then(
      (items) => {
        if (active) setCatalog(items);
      },
      () => {
        if (active) setCatalog('unavailable');
      },
    );
    return () => {
      active = false;
    };
  }, [api]);
  const list = Array.isArray(catalog) ? catalog : null;
  // a saved queue the catalog no longer lists stays visible by its id so it can be removed
  const rows = useMemo(() => {
    if (!list) return [];
    const known = new Set(list.map((item) => item.id));
    return [...list, ...selected.filter((id) => !known.has(id)).map((id) => ({ id, name: id }))];
  }, [list, selected]);
  const save = () => {
    form.clear();
    const queueIds = list
      ? selected
      : [...new Set(typed.split(/[\s,]+/).filter((value) => value.length > 0))];
    setSaving(true);
    api.setGroupQueues(group.id, queueIds).then(
      () => {
        setSaving(false);
        saved(t('setup.groups.queuesSaved'));
        onChanged();
      },
      (failure: unknown) => {
        setSaving(false);
        form.fail(failure);
      },
    );
  };
  return (
    <fieldset className="wfm-fieldset">
      <legend>{t('setup.groups.queuesTitle')}</legend>
      <p className="wfm-muted">{t('setup.groups.queuesHint')}</p>
      {catalog === null ? <ListSkeleton label={t('loading')} rows={2} /> : null}
      {list ? (
        rows.length === 0 ? (
          <p className="wfm-muted">{t('setup.groups.queuesNone')}</p>
        ) : (
          <div className="wfm-checklist" role="group" aria-label={t('setup.groups.queuesTitle')}>
            {rows.map((queue) => (
              <Checkbox
                key={queue.id}
                isSelected={selected.includes(queue.id)}
                onChange={(on) =>
                  setSelected(
                    on ? [...selected, queue.id] : selected.filter((id) => id !== queue.id),
                  )
                }
              >
                {queue.name}
              </Checkbox>
            ))}
          </div>
        )
      ) : null}
      {catalog === 'unavailable' ? (
        <TextField
          label={t('setup.groups.queuesTyped')}
          description={t('setup.groups.queuesTypedHint')}
          value={typed}
          isInvalid={!!form.on('queueIds')}
          errorMessage={form.on('queueIds')}
          onChange={setTyped}
        />
      ) : null}
      {form.banner(['queueIds']) ? (
        <p role="alert" className="wfm-error">
          {form.banner(['queueIds'])}
        </p>
      ) : null}
      <div>
        <Button variant="secondary" isDisabled={saving || catalog === null} onPress={save}>
          {t('setup.groups.queuesSave')}
        </Button>
      </div>
    </fieldset>
  );
}

function HoursSection({
  api,
  group,
  onChanged,
}: {
  api: WfmApi;
  group: PlanningGroup;
  onChanged(): void;
}) {
  const { t } = useTranslation('wfm');
  const [rows, setRows] = useState<HoursDraftRow[]>(() => hoursDraft(group.hours));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ index: number; field: string }>();
  const form = useFormError();
  const patch = (weekday: number, change: Partial<HoursDraftRow>) =>
    setRows(rows.map((row) => (row.weekday === weekday ? { ...row, ...change } : row)));
  const save = () => {
    form.clear();
    setProblem(undefined);
    const result = hoursPayload(rows);
    if (!result.ok) return setProblem({ index: result.index, field: result.field });
    setSaving(true);
    api.setGroupHours(group.id, result.hours).then(
      () => {
        setSaving(false);
        saved(t('setup.groups.hoursSaved'));
        onChanged();
      },
      (failure: unknown) => {
        setSaving(false);
        form.fail(failure);
      },
    );
  };
  return (
    <fieldset className="wfm-fieldset">
      <legend>{t('setup.groups.hoursTitle')}</legend>
      <p className="wfm-muted">{t('setup.groups.hoursHint', { zone: group.timezone })}</p>
      {rows.map((row) => {
        const dayName = t(`setup.groups.weekday.${row.weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6}`);
        const bad = problem?.index === row.weekday ? problem.field : undefined;
        return (
          <div key={row.weekday} className="wfm-hours-row">
            <Checkbox isSelected={row.open} onChange={(open) => patch(row.weekday, { open })}>
              {t(`setup.groups.weekday.${row.weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6}`)}
            </Checkbox>
            {row.open ? (
              <>
                <TextField
                  aria-label={t('setup.groups.opensOn', { day: dayName })}
                  label={t('setup.groups.opens')}
                  placeholder="08:00"
                  value={row.openLocal}
                  maxLength={5}
                  isInvalid={bad === 'openLocal'}
                  errorMessage={bad === 'openLocal' ? t('setup.groups.hoursInvalid') : undefined}
                  onChange={(openLocal) => patch(row.weekday, { openLocal })}
                />
                <TextField
                  aria-label={t('setup.groups.closesOn', { day: dayName })}
                  label={t('setup.groups.closes')}
                  placeholder="17:00"
                  value={row.closeLocal}
                  maxLength={5}
                  isInvalid={bad === 'closeLocal'}
                  errorMessage={bad === 'closeLocal' ? t('setup.groups.hoursInvalid') : undefined}
                  onChange={(closeLocal) => patch(row.weekday, { closeLocal })}
                />
              </>
            ) : (
              <span className="wfm-muted wfm-hours-closed">{t('setup.groups.closed')}</span>
            )}
          </div>
        );
      })}
      {form.banner([]) ? (
        <p role="alert" className="wfm-error">
          {form.banner([])}
        </p>
      ) : null}
      <div>
        <Button variant="secondary" isDisabled={saving} onPress={save}>
          {t('setup.groups.hoursSave')}
        </Button>
      </div>
    </fieldset>
  );
}
