/**
 * #1073 "Shift setup" for the Admin: sites, labor rule sets, shift templates and activity types.
 * Nothing is deleted in round one: a site or template is switched off instead. Every rule is checked again
 * by the API; this page only shows what it answers.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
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
  Tab,
  Table,
  TableBody,
  TableHeader,
  TabList,
  TabPanel,
  Tabs,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import { PlanningGroupsTab } from './wfm-planning-groups.js';
import {
  ACTIVITY_CATEGORIES,
  WfmApiError,
  type ActivityCategory,
  type ActivityType,
  type AdherenceSettings,
  type TimeOffType,
  type LaborRules,
  type LaborRuleSet,
  type ShiftSegment,
  type ShiftTemplate,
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
  type Loaded,
} from '@d-contact/agent-pages/wfm';
import {
  isIanaTimezone,
  shiftWindow,
  timezoneOptions,
  isHexColor,
  wfmErrorKey,
} from '@d-contact/agent-pages/wfm/model';
import '@d-contact/agent-pages/wfm.css';

interface Props {
  api: WfmApi;
  onSignIn?: () => void;
}

type SetupTab =
  'sites' | 'groups' | 'rules' | 'templates' | 'activities' | 'timeOffTypes' | 'adherence';
const TOAST_MS = 5000;
const NONE = '__none__';
const BUILT_IN_ACTIVITIES = ['WORK', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'OFFLINE'] as const;

const saved = (title: string) => toastQueue.add({ title, tone: 'success' }, { timeout: TOAST_MS });

export function WfmSetupPage({ api, onSignIn }: Props) {
  const { t } = useTranslation('wfm');
  const ready = useShellTokens();
  const [tab, setTab] = useState<SetupTab>('sites');
  const [sites, reloadSites] = useLoad(() => api.sites(), 'sites');
  const [rules, reloadRules] = useLoad(() => api.laborRuleSets(), 'rules');
  const [activities, reloadActivities] = useLoad(() => api.activityTypes(), 'activities');
  const [timeOffTypes, reloadTimeOffTypes] = useLoad(() => api.timeOffTypes(), 'time-off-types');
  if (!ready) return null;
  // planners read the sites for their schedules, so only a read that stays with admins tells who may set up
  if (rules.status === 'failed' && rules.error instanceof WfmApiError && rules.error.status === 403)
    return (
      <main className="wfm-root">
        <header className="wfm-head">
          <h1 tabIndex={-1}>{t('setup.title')}</h1>
        </header>
        <section role="alert" className="wfm-alert">
          <p>{t('setup.forbidden')}</p>
        </section>
      </main>
    );
  return (
    <main className="wfm-root">
      <header className="wfm-head">
        <h1 tabIndex={-1}>{t('setup.title')}</h1>
        <p className="wfm-muted">{t('setup.scope')}</p>
      </header>
      <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key as SetupTab)}>
        <TabList aria-label={t('setup.tabs')}>
          <Tab id="sites">{t('setup.sites.tab')}</Tab>
          <Tab id="groups">{t('setup.groups.tab')}</Tab>
          <Tab id="rules">{t('setup.rules.tab')}</Tab>
          <Tab id="templates">{t('setup.templates.tab')}</Tab>
          <Tab id="activities">{t('setup.activities.tab')}</Tab>
          <Tab id="timeOffTypes">{t('setup.timeOffTypes.tab')}</Tab>
          <Tab id="adherence">{t('adherence.settings.tab')}</Tab>
        </TabList>
        <TabPanel id="sites" className="wfm-panel">
          <SitesTab
            api={api}
            state={sites}
            ruleSets={rules.data?.items ?? []}
            onChanged={reloadSites}
            onSignIn={onSignIn}
          />
        </TabPanel>
        <TabPanel id="groups" className="wfm-panel">
          <PlanningGroupsTab api={api} sites={sites.data?.items ?? []} onSignIn={onSignIn} />
        </TabPanel>
        <TabPanel id="rules" className="wfm-panel">
          <RulesTab api={api} state={rules} onChanged={reloadRules} onSignIn={onSignIn} />
        </TabPanel>
        <TabPanel id="templates" className="wfm-panel">
          <TemplatesTab
            api={api}
            sitesState={sites}
            onRetrySites={reloadSites}
            sites={sites.data?.items ?? []}
            activities={activities.data?.items ?? []}
            onSignIn={onSignIn}
          />
        </TabPanel>
        <TabPanel id="activities" className="wfm-panel">
          <ActivitiesTab
            api={api}
            state={activities}
            onChanged={reloadActivities}
            onSignIn={onSignIn}
          />
        </TabPanel>
        <TabPanel id="timeOffTypes" className="wfm-panel">
          <TimeOffTypesTab
            api={api}
            state={timeOffTypes}
            onChanged={reloadTimeOffTypes}
            onSignIn={onSignIn}
          />
        </TabPanel>
        <TabPanel id="adherence" className="wfm-panel">
          <AdherenceSettingsTab
            api={api}
            activities={activities.data?.items ?? []}
            onSignIn={onSignIn}
          />
        </TabPanel>
      </Tabs>
    </main>
  );
}

// ───────────────────────────── sites ─────────────────────────────

function SitesTab({
  api,
  state,
  ruleSets,
  onChanged,
  onSignIn,
}: {
  api: WfmApi;
  state: Loaded<Site>;
  ruleSets: LaborRuleSet[];
  onChanged(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const [editing, setEditing] = useState<Site | 'new' | null>(null);
  const ruleName = (id: string | null) =>
    ruleSets.find((item) => item.id === id)?.name ?? t('setup.sites.noRules');
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('setup.sites.hint')}</p>
        <Button variant="primary" onPress={() => setEditing('new')}>
          {t('setup.sites.add')}
        </Button>
      </div>
      <ListFrame
        state={state}
        label={t('setup.sites.list')}
        empty={t('setup.sites.empty')}
        onRetry={onChanged}
        onSignIn={onSignIn}
      >
        {(items) => (
          <Table aria-label={t('setup.sites.list')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.sites.name')}</Column>
              <Column>{t('setup.sites.timezone')}</Column>
              <Column>{t('setup.sites.rules')}</Column>
              <Column>{t('setup.status')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((site) => (
                <Row key={site.id} id={site.id}>
                  <Cell>
                    <span className="wfm-wrap">{site.name}</span>
                  </Cell>
                  <Cell>{site.timezone}</Cell>
                  <Cell>
                    <span className="wfm-wrap">{ruleName(site.laborRuleSetId)}</span>
                  </Cell>
                  <Cell>
                    <Badge tone={site.isActive ? 'success' : 'neutral'}>
                      {site.isActive ? t('setup.active') : t('setup.inactive')}
                    </Badge>
                  </Cell>
                  <Cell>
                    <Button
                      size="sm"
                      aria-label={t('setup.editItem', { name: site.name })}
                      onPress={() => setEditing(site)}
                    >
                      {t('setup.edit')}
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing ? (
        <SiteDialog
          api={api}
          site={editing === 'new' ? null : editing}
          ruleSets={ruleSets}
          onClose={(changed) => {
            setEditing(null);
            if (changed) onChanged();
          }}
        />
      ) : null}
    </>
  );
}

function SiteDialog({
  api,
  site,
  ruleSets,
  onClose,
}: {
  api: WfmApi;
  site: Site | null;
  ruleSets: LaborRuleSet[];
  onClose(changed: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const zones = useMemo(() => timezoneOptions().map((zone) => ({ id: zone, label: zone })), []);
  const [name, setName] = useState(site?.name ?? '');
  const [timezone, setTimezone] = useState(site?.timezone ?? 'Asia/Bangkok');
  const [ruleSetId, setRuleSetId] = useState(site?.laborRuleSetId ?? NONE);
  const [isActive, setIsActive] = useState(site?.isActive ?? true);
  const [saving, setSaving] = useState(false);
  // the API refuses a new time zone once the site has a schedule: say so before the Admin tries
  const [zoneLocked, setZoneLocked] = useState(false);
  useEffect(() => {
    if (!site) return;
    let active = true;
    api.schedules(site.id).then(
      (list) => {
        if (active) setZoneLocked(list.items.length > 0);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [api, site]);
  const form = useFormError();
  const save = () => {
    form.clear();
    if (!isIanaTimezone(timezone))
      return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'timezone'));
    setSaving(true);
    const laborRuleSetId = ruleSetId === NONE ? null : ruleSetId;
    const request = site
      ? api.updateSite(site.id, {
          expectedVersion: site.version,
          name,
          laborRuleSetId,
          isActive,
          ...(timezone !== site.timezone ? { timezone } : {}),
        })
      : api.createSite({ name, timezone, laborRuleSetId });
    request.then(
      (result) => {
        saved(t('setup.sites.saved', { name: result.name }));
        onClose(true);
      },
      (failure: unknown) => {
        setSaving(false);
        form.fail(failure);
      },
    );
  };
  const zoneError = form.on('timezone');
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={site ? t('setup.sites.editTitle', { name: site.name }) : t('setup.sites.addTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving || !name.trim()} onPress={save}>
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <TextField
          label={t('setup.sites.name')}
          value={name}
          maxLength={80}
          isRequired
          isInvalid={!!form.on('name')}
          errorMessage={form.on('name')}
          onChange={setName}
        />
        <Select
          label={t('setup.sites.timezone')}
          description={zoneLocked ? t('errors.timezoneLocked') : t('setup.sites.timezoneHint')}
          options={zones}
          selectedKey={timezone}
          isDisabled={zoneLocked}
          isInvalid={!!zoneError}
          errorMessage={zoneError && site ? t('errors.timezoneLocked') : zoneError}
          onSelectionChange={(key) => setTimezone(String(key))}
        />
        <Select
          label={t('setup.sites.rules')}
          options={[
            { id: NONE, label: t('setup.sites.noRules') },
            ...ruleSets.map((item) => ({ id: item.id, label: item.name })),
          ]}
          selectedKey={ruleSetId}
          isInvalid={!!form.on('laborRuleSetId')}
          errorMessage={form.on('laborRuleSetId')}
          onSelectionChange={(key) => setRuleSetId(String(key))}
        />
        {site ? (
          <Switch isSelected={isActive} onChange={setIsActive}>
            {t('setup.sites.activeLabel')}
          </Switch>
        ) : null}
        {form.banner(['name', 'timezone', 'laborRuleSetId']) ? (
          <p role="alert" className="wfm-error">
            {form.banner(['name', 'timezone', 'laborRuleSetId'])}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── labor rules ─────────────────────────────

const RULE_FIELDS = [
  'maxHoursPerDay',
  'maxHoursPerWeek',
  'minRestBetweenShiftsHours',
  'maxConsecutiveWorkDays',
  'minDaysOffPerWeek',
  'breakAfterHours',
  'minBreakMinutes',
] as const;
type RuleField = (typeof RULE_FIELDS)[number];

function RulesTab({
  api,
  state,
  onChanged,
  onSignIn,
}: {
  api: WfmApi;
  state: Loaded<LaborRuleSet>;
  onChanged(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const [editing, setEditing] = useState<LaborRuleSet | 'new' | null>(null);
  const summary = (rules: LaborRules) => {
    const parts = RULE_FIELDS.flatMap((field) =>
      rules[field] === undefined ? [] : [t(`setup.rules.short.${field}`, { value: rules[field] })],
    );
    if (rules.overtimePolicy?.allowed)
      parts.push(
        t('setup.rules.short.overtime', { value: rules.overtimePolicy.maxHoursPerWeek ?? 0 }),
      );
    return parts.length ? parts.join(' · ') : t('setup.rules.none');
  };
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('setup.rules.hint')}</p>
        <Button variant="primary" onPress={() => setEditing('new')}>
          {t('setup.rules.add')}
        </Button>
      </div>
      <ListFrame
        state={state}
        label={t('setup.rules.list')}
        empty={t('setup.rules.empty')}
        onRetry={onChanged}
        onSignIn={onSignIn}
      >
        {(items) => (
          <Table aria-label={t('setup.rules.list')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.rules.name')}</Column>
              <Column>{t('setup.rules.summary')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.id} id={item.id}>
                  <Cell>
                    <span className="wfm-wrap">{item.name}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap wfm-muted">{summary(item.rules)}</span>
                  </Cell>
                  <Cell>
                    <Button
                      size="sm"
                      aria-label={t('setup.editItem', { name: item.name })}
                      onPress={() => setEditing(item)}
                    >
                      {t('setup.edit')}
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing ? (
        <RulesDialog
          api={api}
          ruleSet={editing === 'new' ? null : editing}
          onClose={(changed) => {
            setEditing(null);
            if (changed) onChanged();
          }}
        />
      ) : null}
    </>
  );
}

function RulesDialog({
  api,
  ruleSet,
  onClose,
}: {
  api: WfmApi;
  ruleSet: LaborRuleSet | null;
  onClose(changed: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const [name, setName] = useState(ruleSet?.name ?? '');
  const [values, setValues] = useState<Record<RuleField, string>>(
    () =>
      Object.fromEntries(
        RULE_FIELDS.map((field) => [field, String(ruleSet?.rules[field] ?? '')]),
      ) as Record<RuleField, string>,
  );
  const [overtime, setOvertime] = useState(ruleSet?.rules.overtimePolicy?.allowed ?? false);
  const [overtimeHours, setOvertimeHours] = useState(
    String(ruleSet?.rules.overtimePolicy?.maxHoursPerWeek ?? ''),
  );
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  const save = () => {
    form.clear();
    const rules: LaborRules = {};
    for (const field of RULE_FIELDS) {
      const value = numberOf(values[field]);
      if (Number.isNaN(value)) return form.fail(new WfmApiError(400, 'INVALID_LABOR_RULES', field));
      if (value !== undefined) rules[field] = value;
    }
    if (ruleSet?.rules.nightShiftStartLocal)
      rules.nightShiftStartLocal = ruleSet.rules.nightShiftStartLocal;
    if (overtime) {
      const hours = numberOf(overtimeHours);
      if (Number.isNaN(hours))
        return form.fail(
          new WfmApiError(400, 'INVALID_LABOR_RULES', 'overtimePolicy.maxHoursPerWeek'),
        );
      rules.overtimePolicy = {
        allowed: true,
        ...(hours !== undefined ? { maxHoursPerWeek: hours } : {}),
      };
    } else if (ruleSet?.rules.overtimePolicy) {
      rules.overtimePolicy = { allowed: false };
    }
    setSaving(true);
    const request = ruleSet
      ? api.updateLaborRuleSet(ruleSet.id, { expectedVersion: ruleSet.version, name, rules })
      : api.createLaborRuleSet({ name, rules });
    request.then(
      (result) => {
        saved(t('setup.rules.saved', { name: result.name }));
        onClose(true);
      },
      (failure: unknown) => {
        setSaving(false);
        form.fail(failure);
      },
    );
  };
  const fieldError = (field: string) => form.on(field) ?? form.on(`rules.${field}`);
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={
        ruleSet ? t('setup.rules.editTitle', { name: ruleSet.name }) : t('setup.rules.addTitle')
      }
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" isDisabled={saving || !name.trim()} onPress={save}>
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <TextField
          label={t('setup.rules.name')}
          value={name}
          maxLength={80}
          isRequired
          isInvalid={!!form.on('name')}
          errorMessage={form.on('name')}
          onChange={setName}
        />
        <p className="wfm-muted">{t('setup.rules.optional')}</p>
        <div className="wfm-form-grid">
          {RULE_FIELDS.map((field) => (
            <TextField
              key={field}
              label={t(`setup.rules.field.${field}`)}
              inputMode="decimal"
              value={values[field]}
              isInvalid={!!fieldError(field)}
              errorMessage={fieldError(field)}
              onChange={(next) => setValues((current) => ({ ...current, [field]: next }))}
            />
          ))}
        </div>
        <Switch isSelected={overtime} onChange={setOvertime}>
          {t('setup.rules.field.overtimeAllowed')}
        </Switch>
        {overtime ? (
          <TextField
            label={t('setup.rules.field.overtimeHours')}
            description={t('setup.rules.overtimeHint')}
            inputMode="decimal"
            value={overtimeHours}
            isInvalid={!!fieldError('overtimePolicy.maxHoursPerWeek')}
            errorMessage={fieldError('overtimePolicy.maxHoursPerWeek')}
            onChange={setOvertimeHours}
          />
        ) : null}
        {form.banner(['name', 'rules', ...RULE_FIELDS, 'overtimePolicy']) ? (
          <p role="alert" className="wfm-error">
            {form.banner(['name', 'rules', ...RULE_FIELDS, 'overtimePolicy'])}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** a built-in activity in the reader's language, a tenant's own by its name */
function useActivityLabel() {
  const { t } = useTranslation('wfm');
  return (item: ActivityType) =>
    item.builtIn && (BUILT_IN_ACTIVITIES as readonly string[]).includes(item.code)
      ? t(`activity.${item.code as (typeof BUILT_IN_ACTIVITIES)[number]}`)
      : item.name;
}

// ───────────────────────────── shift templates ─────────────────────────────

function TemplatesTab({
  api,
  sitesState,
  onRetrySites,
  sites,
  activities,
  onSignIn,
}: {
  api: WfmApi;
  sitesState: Loaded<Site>;
  onRetrySites(): void;
  sites: Site[];
  activities: ActivityType[];
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const [chosen, setChosen] = useState<string>();
  const siteId = chosen ?? sites.find((site) => site.isActive)?.id ?? sites[0]?.id;
  const [templates, reload] = useLoad(
    () => (siteId ? api.shiftTemplates(siteId) : Promise.resolve({ items: [] })),
    `templates:${siteId ?? ''}`,
  );
  const [editing, setEditing] = useState<ShiftTemplate | 'new' | null>(null);
  const activityName = (code: string) =>
    activities.find((item) => item.code === code)?.name ?? code;
  if (!sites.length) {
    // the site list decides what this tab can show: say why it is empty only once it is known
    if (sitesState.status === 'failed')
      return <LoadAlert error={sitesState.error} onRetry={onRetrySites} onSignIn={onSignIn} />;
    if (sitesState.status === 'loading') return <ListSkeleton label={t('loading')} />;
    return <p className="wfm-empty">{t('setup.templates.noSites')}</p>;
  }
  return (
    <>
      <div className="wfm-toolbar">
        <Select
          className="wfm-filter-select"
          label={t('setup.templates.site')}
          options={sites.map((site) => ({ id: site.id, label: site.name }))}
          selectedKey={siteId ?? null}
          onSelectionChange={(key) => setChosen(String(key))}
        />
        <Button variant="primary" isDisabled={!siteId} onPress={() => setEditing('new')}>
          {t('setup.templates.add')}
        </Button>
      </div>
      <ListFrame
        state={templates}
        label={t('setup.templates.list')}
        empty={t('setup.templates.empty')}
        onRetry={reload}
        onSignIn={onSignIn}
      >
        {(items) => (
          <Table aria-label={t('setup.templates.list')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.templates.code')}</Column>
              <Column>{t('setup.templates.name')}</Column>
              <Column>{t('setup.templates.window')}</Column>
              <Column>{t('setup.templates.segments')}</Column>
              <Column>{t('setup.status')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.id} id={item.id}>
                  <Cell>
                    <span className="wfm-code">{item.code}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">{item.name}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-nowrap">
                      {shiftWindow(item.startLocal, item.durationMin)}
                    </span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap wfm-muted">
                      {item.segments.length
                        ? item.segments
                            .map((segment) =>
                              t('setup.templates.segmentShort', {
                                activity: activityName(segment.activity),
                                window: shiftWindow(
                                  addMinutes(item.startLocal, segment.offsetMin),
                                  segment.durationMin,
                                ),
                              }),
                            )
                            .join(' · ')
                        : t('setup.templates.noSegments')}
                    </span>
                  </Cell>
                  <Cell>
                    <Badge tone={item.isActive ? 'success' : 'neutral'}>
                      {item.isActive ? t('setup.active') : t('setup.inactive')}
                    </Badge>
                  </Cell>
                  <Cell>
                    <Button
                      size="sm"
                      aria-label={t('setup.editItem', { name: item.code })}
                      onPress={() => setEditing(item)}
                    >
                      {t('setup.edit')}
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing && siteId ? (
        <TemplateDialog
          api={api}
          siteId={siteId}
          template={editing === 'new' ? null : editing}
          activities={activities}
          onClose={(changed) => {
            setEditing(null);
            if (changed) reload();
          }}
        />
      ) : null}
    </>
  );
}

/** "HH:MM" plus minutes, on the wall clock */
export function addMinutes(localTime: string, minutes: number): string {
  const [hours, mins] = localTime.split(':').map(Number) as [number, number];
  const total = (((hours * 60 + mins + minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** minutes from the shift start to a wall clock time inside the shift (past midnight wraps) */
export function offsetFrom(startLocal: string, at: string): number {
  const minutes = (value: string) => {
    const [hours, mins] = value.split(':').map(Number) as [number, number];
    return hours * 60 + mins;
  };
  return (((minutes(at) - minutes(startLocal)) % 1440) + 1440) % 1440;
}

interface SegmentDraft {
  key: string;
  activity: string;
  start: string;
  minutes: string;
}

function TemplateDialog({
  api,
  siteId,
  template,
  activities,
  onClose,
}: {
  api: WfmApi;
  siteId: string;
  template: ShiftTemplate | null;
  activities: ActivityType[];
  onClose(changed: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const activityLabel = useActivityLabel();
  const ids = useId();
  const counter = useRef(0);
  const nextKey = () => `${ids}-${(counter.current += 1)}`;
  const [code, setCode] = useState(template?.code ?? '');
  const [name, setName] = useState(template?.name ?? '');
  const [start, setStart] = useState(template?.startLocal ?? '09:00');
  const [hours, setHours] = useState(
    template ? String(Math.round((template.durationMin / 60) * 100) / 100) : '9',
  );
  const [isActive, setIsActive] = useState(template?.isActive ?? true);
  const [segments, setSegments] = useState<SegmentDraft[]>(() =>
    (template?.segments ?? []).map((segment) => ({
      key: nextKey(),
      activity: segment.activity,
      start: addMinutes(template!.startLocal, segment.offsetMin),
      minutes: String(segment.durationMin),
    })),
  );
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  const activityOptions = activities
    .filter((item) => item.code !== 'WORK')
    .map((item) => ({ id: item.code, label: activityLabel(item) }));
  const save = () => {
    form.clear();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start))
      return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'startLocal'));
    const length = numberOf(hours);
    if (length === undefined || Number.isNaN(length))
      return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'durationMin'));
    const durationMin = Math.round(length * 60);
    const parsed: ShiftSegment[] = [];
    for (const [index, segment] of segments.entries()) {
      const minutes = numberOf(segment.minutes);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(segment.start))
        return form.fail(new WfmApiError(400, 'INVALID_SEGMENTS', `segments.${index}.offsetMin`));
      if (minutes === undefined || Number.isNaN(minutes) || !Number.isInteger(minutes))
        return form.fail(new WfmApiError(400, 'INVALID_SEGMENTS', `segments.${index}.durationMin`));
      parsed.push({
        activity: segment.activity,
        offsetMin: offsetFrom(start, segment.start),
        durationMin: minutes,
      });
    }
    // the server checks segments in start order and names them by that order: send them sorted and map back
    const order = parsed
      .map((_, index) => index)
      .sort((a, b) => parsed[a]!.offsetMin - parsed[b]!.offsetMin);
    const sorted = order.map((index) => parsed[index]!);
    setSaving(true);
    const request = template
      ? api.updateShiftTemplate(template.id, {
          expectedVersion: template.version,
          name,
          startLocal: start,
          durationMin,
          segments: sorted,
          isActive,
        })
      : api.createShiftTemplate({
          siteId,
          code,
          name,
          startLocal: start,
          durationMin,
          segments: sorted,
        });
    request.then(
      (result) => {
        saved(t('setup.templates.saved', { code: result.code }));
        onClose(true);
      },
      (failure: unknown) => {
        setSaving(false);
        const match =
          failure instanceof WfmApiError
            ? /^segments\.(\d+)\.(.+)$/.exec(failure.field ?? '')
            : null;
        form.fail(
          match && failure instanceof WfmApiError && order[Number(match[1])] !== undefined
            ? new WfmApiError(
                failure.status,
                failure.code,
                `segments.${order[Number(match[1])]}.${match[2]}`,
              )
            : failure,
        );
      },
    );
  };
  // the server names the sorted segment; the order here is the order the Admin typed, sorted the same way
  const segmentError = (index: number, part: 'activity' | 'offsetMin' | 'durationMin') =>
    form.on(`segments.${index}.${part}`);
  return (
    <Dialog
      isOpen
      className="wfm-dialog-wide"
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={
        template
          ? t('setup.templates.editTitle', { code: template.code })
          : t('setup.templates.addTitle')
      }
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            isDisabled={saving || !name.trim() || (!template && !code.trim())}
            onPress={save}
          >
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <div className="wfm-form-grid">
          <TextField
            label={t('setup.templates.code')}
            description={t('setup.templates.codeHint')}
            value={code}
            maxLength={16}
            isRequired
            isReadOnly={!!template}
            isInvalid={!!form.on('code')}
            errorMessage={form.on('code')}
            onChange={setCode}
          />
          <TextField
            label={t('setup.templates.name')}
            value={name}
            maxLength={80}
            isRequired
            isInvalid={!!form.on('name')}
            errorMessage={form.on('name')}
            onChange={setName}
          />
          <TextField
            label={t('setup.templates.start')}
            description={t('setup.templates.startHint')}
            value={start}
            maxLength={5}
            isInvalid={!!form.on('startLocal')}
            errorMessage={form.on('startLocal')}
            onChange={setStart}
          />
          <TextField
            label={t('setup.templates.hours')}
            inputMode="decimal"
            value={hours}
            isInvalid={!!form.on('durationMin')}
            errorMessage={form.on('durationMin')}
            onChange={setHours}
          />
        </div>
        <fieldset className="wfm-fieldset">
          <legend>{t('setup.templates.segments')}</legend>
          <p className="wfm-muted">{t('setup.templates.segmentsHint')}</p>
          {segments.map((segment, index) => (
            <div key={segment.key} className="wfm-segment-row">
              <Select
                label={t('setup.templates.segmentActivity')}
                options={activityOptions}
                selectedKey={segment.activity}
                isInvalid={!!segmentError(index, 'activity')}
                errorMessage={segmentError(index, 'activity')}
                onSelectionChange={(key) =>
                  setSegments((current) =>
                    current.map((item) =>
                      item.key === segment.key ? { ...item, activity: String(key) } : item,
                    ),
                  )
                }
              />
              <TextField
                label={t('setup.templates.segmentStart')}
                value={segment.start}
                maxLength={5}
                isInvalid={!!segmentError(index, 'offsetMin')}
                errorMessage={segmentError(index, 'offsetMin')}
                onChange={(next) =>
                  setSegments((current) =>
                    current.map((item) =>
                      item.key === segment.key ? { ...item, start: next } : item,
                    ),
                  )
                }
              />
              <TextField
                label={t('setup.templates.segmentMinutes')}
                inputMode="numeric"
                value={segment.minutes}
                isInvalid={!!segmentError(index, 'durationMin')}
                errorMessage={segmentError(index, 'durationMin')}
                onChange={(next) =>
                  setSegments((current) =>
                    current.map((item) =>
                      item.key === segment.key ? { ...item, minutes: next } : item,
                    ),
                  )
                }
              />
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('setup.templates.removeSegment', { index: index + 1 })}
                onPress={() =>
                  setSegments((current) => current.filter((item) => item.key !== segment.key))
                }
              >
                {t('setup.templates.remove')}
              </Button>
            </div>
          ))}
          <Button
            variant="secondary"
            size="sm"
            isDisabled={segments.length >= 12}
            onPress={() =>
              setSegments((current) => [
                ...current,
                { key: nextKey(), activity: 'BREAK', start: addMinutes(start, 120), minutes: '15' },
              ])
            }
          >
            {t('setup.templates.addSegment')}
          </Button>
        </fieldset>
        {template ? (
          <Switch isSelected={isActive} onChange={setIsActive}>
            {t('setup.templates.activeLabel')}
          </Switch>
        ) : null}
        {template ? <p className="wfm-muted">{t('setup.templates.editNote')}</p> : null}
        {form.banner(['code', 'name', 'startLocal', 'durationMin', 'segments']) ? (
          <p role="alert" className="wfm-error">
            {form.banner(['code', 'name', 'startLocal', 'durationMin', 'segments'])}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── activity types ─────────────────────────────

const BUILT_IN = ['WORK', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'OFFLINE'] as const;
const isBuiltIn = (code: string): code is (typeof BUILT_IN)[number] =>
  (BUILT_IN as readonly string[]).includes(code);

function ActivitiesTab({
  api,
  state,
  onChanged,
  onSignIn,
}: {
  api: WfmApi;
  state: Loaded<ActivityType>;
  onChanged(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const [editing, setEditing] = useState<ActivityType | 'new' | null>(null);
  const yes = (value: boolean) => (value ? t('setup.yes') : t('setup.no'));
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('setup.activities.hint')}</p>
        <Button variant="primary" onPress={() => setEditing('new')}>
          {t('setup.activities.add')}
        </Button>
      </div>
      <ListFrame
        state={state}
        label={t('setup.activities.list')}
        empty={t('setup.activities.empty')}
        onRetry={onChanged}
        onSignIn={onSignIn}
      >
        {(items) => (
          <Table aria-label={t('setup.activities.list')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.activities.code')}</Column>
              <Column>{t('setup.activities.name')}</Column>
              <Column>{t('setup.activities.category')}</Column>
              <Column>{t('setup.activities.color')}</Column>
              <Column>{t('setup.activities.paid')}</Column>
              <Column>{t('setup.activities.countsAdherence')}</Column>
              <Column>{t('setup.activities.source')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.code} id={item.code}>
                  <Cell>
                    <span className="wfm-code">{item.code}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">
                      {item.builtIn
                        ? t(`activity.${item.code}`, { defaultValue: item.name })
                        : item.name}
                    </span>
                  </Cell>
                  <Cell>{t(`setup.activities.categories.${item.category}`)}</Cell>
                  <Cell>
                    {item.color ? (
                      <span className="wfm-color">
                        <span
                          className="wfm-swatch"
                          style={{ background: item.color }}
                          aria-hidden="true"
                        />
                        <span className="wfm-code">{item.color}</span>
                      </span>
                    ) : (
                      '—'
                    )}
                  </Cell>
                  <Cell>{yes(item.isPaid)}</Cell>
                  <Cell>{yes(item.countsAdherence)}</Cell>
                  <Cell>
                    <Badge tone={item.builtIn ? 'neutral' : 'info'}>
                      {item.builtIn ? t('setup.activities.builtIn') : t('setup.activities.custom')}
                    </Badge>
                  </Cell>
                  <Cell>
                    {item.builtIn ? (
                      '—'
                    ) : (
                      <Button
                        size="sm"
                        aria-label={t('setup.editItem', { name: item.name })}
                        onPress={() => setEditing(item)}
                      >
                        {t('setup.edit')}
                      </Button>
                    )}
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {editing ? (
        <ActivityDialog
          api={api}
          activity={editing === 'new' ? null : editing}
          onClose={(changed) => {
            setEditing(null);
            if (changed) onChanged();
          }}
        />
      ) : null}
    </>
  );
}

function ActivityDialog({
  api,
  activity,
  onClose,
}: {
  api: WfmApi;
  activity: ActivityType | null;
  onClose(changed: boolean): void;
}) {
  const { t } = useTranslation('wfm');
  const [code, setCode] = useState(activity?.code ?? '');
  const [name, setName] = useState(activity?.name ?? '');
  const [isPaid, setIsPaid] = useState(activity?.isPaid ?? true);
  const [category, setCategory] = useState<ActivityCategory>(
    activity?.category ?? 'NON_PRODUCTIVE',
  );
  const [color, setColor] = useState(activity?.color ?? '');
  const [countsAdherence, setCountsAdherence] = useState(activity?.countsAdherence ?? true);
  const [agentEditable, setAgentEditable] = useState(activity?.agentEditable ?? false);
  const [payrollCode, setPayrollCode] = useState(activity?.payrollCode ?? '');
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  const colorText = color.trim().toLowerCase();
  const colorInvalid = colorText !== '' && !isHexColor(colorText);
  const save = () => {
    form.clear();
    if (colorInvalid) return form.fail(new WfmApiError(400, 'INVALID_INPUT', 'color'));
    setSaving(true);
    const shape = {
      isPaid,
      category,
      countsAdherence,
      agentEditable,
      ...(colorText ? { color: colorText } : {}),
      ...(payrollCode.trim() ? { payrollCode: payrollCode.trim() } : {}),
    };
    const request =
      activity && activity.version !== null
        ? api.updateActivityType(activity.code, {
            expectedVersion: activity.version,
            name,
            ...shape,
          })
        : api.createActivityType({ code: code.trim().toUpperCase(), name, ...shape });
    request.then(
      (result) => {
        saved(
          t(activity ? 'setup.activities.updated' : 'setup.activities.saved', {
            code: result.code,
          }),
        );
        onClose(true);
      },
      (failure: unknown) => {
        setSaving(false);
        form.fail(failure);
      },
    );
  };
  const fields = ['code', 'name', 'category', 'color', 'payrollCode'] as const;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose(false))}
      title={
        activity
          ? t('setup.activities.editTitle', { name: activity.name })
          : t('setup.activities.addTitle')
      }
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            isDisabled={saving || !code.trim() || !name.trim() || colorInvalid}
            onPress={save}
          >
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        {activity ? (
          <p className="wfm-muted">
            {t('setup.activities.code')}: <span className="wfm-code">{activity.code}</span>
          </p>
        ) : (
          <TextField
            label={t('setup.activities.code')}
            description={t('setup.activities.codeHint')}
            value={code}
            maxLength={32}
            isRequired
            isInvalid={!!form.on('code')}
            errorMessage={form.on('code')}
            onChange={setCode}
          />
        )}
        <TextField
          label={t('setup.activities.name')}
          value={name}
          maxLength={80}
          isRequired
          isInvalid={!!form.on('name')}
          errorMessage={form.on('name')}
          onChange={setName}
        />
        <Select
          label={t('setup.activities.category')}
          description={t('setup.activities.categoryHint')}
          options={ACTIVITY_CATEGORIES.map((value) => ({
            id: value,
            label: t(`setup.activities.categories.${value}`),
          }))}
          selectedKey={category}
          isInvalid={!!form.on('category')}
          errorMessage={form.on('category')}
          onSelectionChange={(key) => setCategory(String(key) as ActivityCategory)}
        />
        <div className="wfm-color-field">
          <TextField
            label={t('setup.activities.color')}
            description={t('setup.activities.colorHint')}
            value={color}
            maxLength={7}
            isInvalid={colorInvalid || !!form.on('color')}
            errorMessage={colorInvalid ? t('errors.invalidColor') : form.on('color')}
            onChange={setColor}
          />
          <span
            className="wfm-swatch wfm-swatch-lg"
            style={colorText && !colorInvalid ? { background: colorText } : undefined}
            aria-hidden="true"
          />
        </div>
        <Checkbox isSelected={isPaid} onChange={setIsPaid}>
          {t('setup.activities.paid')}
        </Checkbox>
        <Checkbox isSelected={countsAdherence} onChange={setCountsAdherence}>
          {t('setup.activities.countsAdherence')}
        </Checkbox>
        <Checkbox isSelected={agentEditable} onChange={setAgentEditable}>
          {t('setup.activities.agentEditable')}
        </Checkbox>
        <TextField
          label={t('setup.activities.payrollCode')}
          value={payrollCode}
          maxLength={32}
          isInvalid={!!form.on('payrollCode')}
          errorMessage={form.on('payrollCode')}
          onChange={setPayrollCode}
        />
        {form.banner(fields) ? (
          <p role="alert" className="wfm-error">
            {form.banner(fields)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── time-off types (#1080) ─────────────────────────────

const BUILT_IN_TIME_OFF = ['ANNUAL', 'SICK', 'PERSONAL', 'UNPAID'] as const;

function TimeOffTypesTab({
  api,
  state,
  onChanged,
  onSignIn,
}: {
  api: WfmApi;
  state: Loaded<TimeOffType>;
  onChanged(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const label = (item: TimeOffType) =>
    item.builtIn && (BUILT_IN_TIME_OFF as readonly string[]).includes(item.code)
      ? t(`timeOff.types.${item.code as (typeof BUILT_IN_TIME_OFF)[number]}`)
      : item.name;
  const toggle = (item: TimeOffType) => {
    setBusy(item.code);
    api.setTimeOffTypeActive(item.code, !item.isActive).then(
      () => {
        saved(t('setup.timeOffTypes.saved', { code: item.code }));
        setBusy(null);
        onChanged();
      },
      (failure: unknown) => {
        setBusy(null);
        toastQueue.add(
          { title: t(`errors.${wfmErrorKey(failure).key}`), tone: 'critical' },
          { timeout: TOAST_MS },
        );
      },
    );
  };
  return (
    <>
      <div className="wfm-toolbar">
        <p className="wfm-muted">{t('setup.timeOffTypes.hint')}</p>
        <Button variant="primary" onPress={() => setAdding(true)}>
          {t('setup.timeOffTypes.add')}
        </Button>
      </div>
      <ListFrame
        state={state}
        label={t('setup.timeOffTypes.list')}
        empty={t('setup.timeOffTypes.empty')}
        onRetry={onChanged}
        onSignIn={onSignIn}
      >
        {(items) => (
          <Table aria-label={t('setup.timeOffTypes.list')}>
            <TableHeader>
              <Column isRowHeader>{t('setup.activities.code')}</Column>
              <Column>{t('setup.activities.name')}</Column>
              <Column>{t('setup.timeOffTypes.paid')}</Column>
              <Column>{t('setup.status')}</Column>
              <Column>{t('setup.action')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.code} id={item.code}>
                  <Cell>
                    <span className="wfm-code">{item.code}</span>
                  </Cell>
                  <Cell>
                    <span className="wfm-wrap">{label(item)}</span>
                  </Cell>
                  <Cell>{item.isPaid ? t('setup.yes') : t('setup.no')}</Cell>
                  <Cell>
                    <Badge tone={item.isActive ? 'success' : 'neutral'}>
                      {item.isActive ? t('setup.active') : t('setup.inactive')}
                    </Badge>
                  </Cell>
                  <Cell>
                    {item.builtIn ? (
                      <span className="wfm-muted">{t('setup.activities.builtIn')}</span>
                    ) : (
                      <Button
                        size="sm"
                        isDisabled={busy === item.code}
                        aria-label={
                          item.isActive
                            ? t('setup.timeOffTypes.switchOffItem', { code: item.code })
                            : t('setup.timeOffTypes.switchOnItem', { code: item.code })
                        }
                        onPress={() => toggle(item)}
                      >
                        {item.isActive
                          ? t('setup.timeOffTypes.switchOff')
                          : t('setup.timeOffTypes.switchOn')}
                      </Button>
                    )}
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        )}
      </ListFrame>
      {adding ? (
        <TimeOffTypeDialog
          api={api}
          onClose={(changed) => {
            setAdding(false);
            if (changed) onChanged();
          }}
        />
      ) : null}
    </>
  );
}

function TimeOffTypeDialog({ api, onClose }: { api: WfmApi; onClose(changed: boolean): void }) {
  const { t } = useTranslation('wfm');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [isPaid, setIsPaid] = useState(true);
  const [saving, setSaving] = useState(false);
  const form = useFormError();
  const save = () => {
    form.clear();
    setSaving(true);
    api.createTimeOffType({ code: code.trim().toUpperCase(), name, isPaid }).then(
      (result) => {
        saved(t('setup.timeOffTypes.saved', { code: result.code }));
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
      title={t('setup.timeOffTypes.addTitle')}
      footer={(close) => (
        <>
          <Button variant="secondary" onPress={close}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            isDisabled={saving || !code.trim() || !name.trim()}
            onPress={save}
          >
            {t('save')}
          </Button>
        </>
      )}
    >
      <div className="wfm-form">
        <TextField
          label={t('setup.activities.code')}
          description={t('setup.timeOffTypes.codeHint')}
          value={code}
          maxLength={32}
          isRequired
          isInvalid={!!form.on('code')}
          errorMessage={form.on('code')}
          onChange={setCode}
        />
        <TextField
          label={t('setup.activities.name')}
          value={name}
          maxLength={80}
          isRequired
          isInvalid={!!form.on('name')}
          errorMessage={form.on('name')}
          onChange={setName}
        />
        <Checkbox isSelected={isPaid} onChange={setIsPaid}>
          {t('setup.timeOffTypes.paid')}
        </Checkbox>
        {form.banner(['code', 'name']) ? (
          <p role="alert" className="wfm-error">
            {form.banner(['code', 'name'])}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

// ───────────────────────────── adherence settings (#1080) ─────────────────────────────

const ADHERENCE_FIELDS = [
  'graceSec',
  'exceptionMinSec',
  'alertSec',
  'goodPct',
  'fairPct',
  'dailyTargetPct',
  'reasonMap',
] as const;

interface MapRow {
  key: string;
  reasonCode: string;
  activityCode: string;
}

function AdherenceSettingsTab({
  api,
  activities,
  onSignIn,
}: {
  api: WfmApi;
  activities: ActivityType[];
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const activityLabel = useActivityLabel();
  const ids = useId();
  const counter = useRef(0);
  const nextKey = () => `${ids}-${(counter.current += 1)}`;
  const [state, reload] = useLoad(() => api.adherenceSettings(), 'adherence-settings');
  const [form, setForm] = useState<{
    grace: string;
    exception: string;
    alert: string;
    good: string;
    fair: string;
    target: string;
    rows: MapRow[];
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const errors = useFormError();
  const current: AdherenceSettings | undefined = state.data;
  // the form starts from what is saved, once it has loaded
  const values =
    form ??
    (current
      ? {
          grace: String(Math.round(current.graceSec / 60)),
          exception: String(Math.round(current.exceptionMinSec / 60)),
          alert: String(Math.round(current.alertSec / 60)),
          good: String(current.goodPct),
          fair: String(current.fairPct),
          target: String(current.dailyTargetPct),
          rows: current.reasonMap.map((item) => ({ key: nextKey(), ...item })),
        }
      : null);
  if (state.status === 'failed' && !current)
    return <LoadAlert error={state.error} onRetry={reload} onSignIn={onSignIn} />;
  if (!values || !current) return <ListSkeleton label={t('loading')} />;
  const set = (patch: Partial<typeof values>) => setForm({ ...values, ...patch });
  const options = activities
    .filter((item) => item.code !== 'WORK')
    .map((item) => ({ id: item.code, label: activityLabel(item) }));
  const save = () => {
    errors.clear();
    const grace = numberOf(values.grace);
    const exception = numberOf(values.exception);
    if (grace === undefined || Number.isNaN(grace))
      return errors.fail(new WfmApiError(400, 'INVALID_INPUT', 'graceSec'));
    if (exception === undefined || Number.isNaN(exception))
      return errors.fail(new WfmApiError(400, 'INVALID_INPUT', 'exceptionMinSec'));
    const alert = numberOf(values.alert);
    const good = numberOf(values.good);
    const fair = numberOf(values.fair);
    const target = numberOf(values.target);
    if (alert === undefined || Number.isNaN(alert))
      return errors.fail(new WfmApiError(400, 'INVALID_INPUT', 'alertSec'));
    if (good === undefined || Number.isNaN(good) || good > 100)
      return errors.fail(new WfmApiError(400, 'INVALID_INPUT', 'goodPct'));
    if (fair === undefined || Number.isNaN(fair) || fair > good)
      return errors.fail(new WfmApiError(400, 'INVALID_INPUT', 'fairPct'));
    if (target === undefined || Number.isNaN(target) || target > 100)
      return errors.fail(new WfmApiError(400, 'INVALID_INPUT', 'dailyTargetPct'));
    setSaving(true);
    api
      .saveAdherenceSettings({
        expectedVersion: current.version,
        graceSec: Math.round(grace * 60),
        exceptionMinSec: Math.round(exception * 60),
        alertSec: Math.round(alert * 60),
        goodPct: good,
        fairPct: fair,
        dailyTargetPct: target,
        reasonMap: values.rows
          .filter((row) => row.reasonCode.trim())
          .map((row) => ({
            reasonCode: row.reasonCode.trim().toUpperCase(),
            activityCode: row.activityCode,
          })),
      })
      .then(
        () => {
          saved(t('adherence.settings.saved'));
          setSaving(false);
          setForm(null);
          reload();
        },
        (failure: unknown) => {
          setSaving(false);
          errors.fail(failure);
        },
      );
  };
  return (
    <form
      className="wfm-form wfm-settings"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <p className="wfm-muted">{t('adherence.settings.hint')}</p>
      <div className="wfm-form-grid">
        <TextField
          label={t('adherence.settings.grace')}
          description={t('adherence.settings.graceHint')}
          inputMode="numeric"
          value={values.grace}
          isInvalid={!!errors.on('graceSec')}
          errorMessage={errors.on('graceSec')}
          onChange={(grace) => set({ grace })}
        />
        <TextField
          label={t('adherence.settings.exception')}
          inputMode="numeric"
          value={values.exception}
          isInvalid={!!errors.on('exceptionMinSec')}
          errorMessage={errors.on('exceptionMinSec')}
          onChange={(exception) => set({ exception })}
        />
        <TextField
          label={t('adherence.settings.alert')}
          description={t('adherence.settings.alertHint')}
          inputMode="numeric"
          value={values.alert}
          isInvalid={!!errors.on('alertSec')}
          errorMessage={errors.on('alertSec')}
          onChange={(alert) => set({ alert })}
        />
        <TextField
          label={t('adherence.settings.good')}
          description={t('adherence.settings.goodHint')}
          inputMode="decimal"
          value={values.good}
          isInvalid={!!errors.on('goodPct')}
          errorMessage={errors.on('goodPct')}
          onChange={(good) => set({ good })}
        />
        <TextField
          label={t('adherence.settings.fair')}
          description={t('adherence.settings.fairHint')}
          inputMode="decimal"
          value={values.fair}
          isInvalid={!!errors.on('fairPct')}
          errorMessage={errors.on('fairPct')}
          onChange={(fair) => set({ fair })}
        />
        <TextField
          label={t('adherence.settings.target')}
          description={t('adherence.settings.targetHint')}
          inputMode="decimal"
          value={values.target}
          isInvalid={!!errors.on('dailyTargetPct')}
          errorMessage={errors.on('dailyTargetPct')}
          onChange={(target) => set({ target })}
        />
      </div>
      <fieldset className="wfm-fieldset">
        <legend>{t('adherence.settings.mapTitle')}</legend>
        <p className="wfm-muted">{t('adherence.settings.mapHint')}</p>
        {values.rows.map((row, index) => (
          <div key={row.key} className="wfm-segment-row wfm-map-row">
            <TextField
              label={t('adherence.settings.reasonCode')}
              value={row.reasonCode}
              maxLength={64}
              isInvalid={!!errors.on(`reasonMap.${index}.reasonCode`)}
              errorMessage={errors.on(`reasonMap.${index}.reasonCode`)}
              onChange={(reasonCode) =>
                set({
                  rows: values.rows.map((item) =>
                    item.key === row.key ? { ...item, reasonCode } : item,
                  ),
                })
              }
            />
            <Select
              label={t('adherence.settings.activity')}
              options={options}
              selectedKey={row.activityCode}
              isInvalid={!!errors.on(`reasonMap.${index}.activityCode`)}
              errorMessage={errors.on(`reasonMap.${index}.activityCode`)}
              onSelectionChange={(key) =>
                set({
                  rows: values.rows.map((item) =>
                    item.key === row.key ? { ...item, activityCode: String(key) } : item,
                  ),
                })
              }
            />
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('adherence.settings.removeRow', { index: index + 1 })}
              onPress={() => set({ rows: values.rows.filter((item) => item.key !== row.key) })}
            >
              {t('setup.templates.remove')}
            </Button>
          </div>
        ))}
        <Button
          variant="secondary"
          size="sm"
          isDisabled={values.rows.length >= 100}
          onPress={() =>
            set({
              rows: [...values.rows, { key: nextKey(), reasonCode: '', activityCode: 'BREAK' }],
            })
          }
        >
          {t('adherence.settings.addRow')}
        </Button>
      </fieldset>
      {errors.banner(ADHERENCE_FIELDS) ? (
        <p role="alert" className="wfm-error">
          {errors.banner(ADHERENCE_FIELDS)}
        </p>
      ) : null}
      <div>
        <Button type="submit" variant="primary" isDisabled={saving}>
          {t('adherence.settings.save')}
        </Button>
      </div>
    </form>
  );
}
