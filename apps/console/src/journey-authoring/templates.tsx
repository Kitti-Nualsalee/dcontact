/**
 * J5.6 (#344): template catalog, instantiate and explicit upgrade (#330)
 *
 * - instantiate references a template by id + version + the content digest being viewed; if the server has another version it conflicts
 * - parameter values live only in this form and the request, and are never stored in any browser storage
 * - an upgrade is a proposal where the user must choose how to resolve every conflict, and gets a new draft revision — it does not publish
 */
import { useEffect, useId, useState } from 'react';
import type {
  JourneyTemplateConflictResolution,
  JourneyTemplateParameterV1,
  JourneyTemplateParameterValue,
  JourneyTemplateUpgradeProposalV1,
  JourneyTemplateVersionViewV1,
} from '@d-contact/cxa-contracts';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select } from '@d-contact/ui-react';
import { JourneyAuthoringApiError, type JourneyAuthoringApi, type JourneySnapshot } from './api.js';
import { errorMessage } from './model.js';

const BLOCKING = new Set(['PARAMETER_REQUIRED_UNBOUND', 'UNKNOWN_NODE_OR_CAPABILITY']);

/** option id that clears an optional ENUM/BOOLEAN parameter — never a real value (they are codes) */
const NO_VALUE = '__no-value__';

function parameterValue(
  parameter: JourneyTemplateParameterV1,
  raw: string,
): JourneyTemplateParameterValue | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (parameter.type === 'BOOLEAN') return text === 'true';
  if (parameter.type === 'INTEGER' || parameter.type === 'DURATION_SECONDS') return Number(text);
  return text;
}

function ParameterInput({
  parameter,
  value,
  onChange,
}: {
  parameter: JourneyTemplateParameterV1;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation('journeys');
  const inputId = useId();
  const label = `${parameter.parameterKey}${parameter.required ? ' *' : ''}`;
  const hint =
    parameter.type === 'OPAQUE_RESOURCE_REF'
      ? t('templates.hintResource', { kind: parameter.resourceKind })
      : parameter.type === 'INTEGER' || parameter.type === 'DURATION_SECONDS'
        ? t('templates.hintRange', { min: parameter.min, max: parameter.max })
        : parameter.type;
  if (parameter.type === 'ENUM' || parameter.type === 'BOOLEAN') {
    return (
      <Select
        className="j5-field"
        label={label}
        placeholder={t('templates.choose')}
        description={hint}
        isRequired={parameter.required}
        options={[
          // an optional parameter can be cleared again, as the old empty option allowed
          ...(parameter.required ? [] : [{ id: NO_VALUE, label: t('templates.choose') }]),
          ...(parameter.type === 'ENUM' ? parameter.values : ['true', 'false']).map((option) => ({
            id: option,
            label:
              parameter.type === 'BOOLEAN'
                ? t(option === 'true' ? 'templates.boolean.true' : 'templates.boolean.false')
                : option,
          })),
        ]}
        selectedKey={value === '' ? null : value}
        onSelectionChange={(key) => onChange(key === null || key === NO_VALUE ? '' : String(key))}
      />
    );
  }
  return (
    <div className="j5-field">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        type="text"
        autoComplete="off"
        value={value}
        aria-required={parameter.required}
        onChange={(event) => onChange(event.target.value)}
      />
      <small className="j5-help">{hint}</small>
    </div>
  );
}

export function TemplateCatalog({
  api,
  readOnly,
  onInstantiated,
}: {
  api: JourneyAuthoringApi;
  readOnly: boolean;
  onInstantiated: (journeyId: string) => void;
}) {
  const teamId = useId();
  const nameId = useId();
  const [templates, setTemplates] = useState<JourneyTemplateVersionViewV1[] | null>(null);
  const [selected, setSelected] = useState<JourneyTemplateVersionViewV1 | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [team, setTeam] = useState('');
  const [name, setName] = useState('');
  const { t } = useTranslation('journeys');
  // keep the code and translate at render — switching language changes the error message accordingly
  const [error, setError] = useState<{ code?: string } | null>(null);
  const [intentKey, setIntentKey] = useState<string | null>(null);

  useEffect(() => {
    api
      .templates()
      .then((page) => setTemplates(page.items))
      .catch((failure: unknown) =>
        setError({ code: failure instanceof JourneyAuthoringApiError ? failure.code : undefined }),
      );
  }, [api]);

  const choose = (template: JourneyTemplateVersionViewV1) => {
    setSelected(template);
    setValues(
      Object.fromEntries(
        template.content.parameterSchema.map((parameter) => [
          parameter.parameterKey,
          'default' in parameter && parameter.default !== undefined
            ? String(parameter.default)
            : '',
        ]),
      ),
    );
    setName(template.name);
    setIntentKey(null);
    setError(null);
  };

  const instantiate = async () => {
    if (!selected) return;
    const bindings: Record<string, JourneyTemplateParameterValue> = {};
    for (const parameter of selected.content.parameterSchema) {
      const value = parameterValue(parameter, values[parameter.parameterKey] ?? '');
      if (value !== undefined) bindings[parameter.parameterKey] = value;
    }
    // one key per intent: pressing again after a network drop does not create a duplicate Journey
    const key = intentKey ?? `instantiate-${crypto.randomUUID()}`;
    setIntentKey(key);
    setError(null);
    try {
      const result = await api.instantiate(
        selected.templateId,
        selected.version,
        {
          expectedContentDigest: selected.contentDigest,
          bindings,
          targetOwnerTeamId: team.trim(),
          name: name.trim(),
        },
        key,
      );
      onInstantiated(result.journeyId);
    } catch (failure) {
      if (failure instanceof JourneyAuthoringApiError) setIntentKey(null);
      setError({ code: failure instanceof JourneyAuthoringApiError ? failure.code : undefined });
    }
  };

  return (
    <section className="j5-panel" aria-labelledby="j5-template-heading">
      <h2 id="j5-template-heading">{t('templates.heading')}</h2>
      {templates === null && !error ? <p role="status">{t('templates.loading')}</p> : null}
      {templates?.length === 0 ? <p>{t('templates.empty')}</p> : null}
      <ul className="j5-template-list">
        {templates?.map((template) => (
          <li key={`${template.templateId}-${template.version}`}>
            <button
              type="button"
              className="j5-link"
              aria-current={selected?.templateId === template.templateId ? 'true' : undefined}
              onClick={() => choose(template)}
            >
              {template.name}
            </button>
            <span className="j5-help">
              {t('templates.meta', {
                origin:
                  template.origin === 'PLATFORM_BUILTIN'
                    ? t('templates.builtin')
                    : t('templates.tenant'),
                version: template.version,
                deprecated: template.lifecycle === 'DEPRECATED' ? t('templates.deprecated') : '',
              })}
            </span>
          </li>
        ))}
      </ul>
      {selected && !readOnly ? (
        <form
          className="j5-template-form"
          aria-label={t('templates.formLabel', { name: selected.name })}
          onSubmit={(event) => {
            event.preventDefault();
            void instantiate();
          }}
        >
          <div className="j5-field">
            <label htmlFor={nameId}>{t('templates.name')}</label>
            <input
              id={nameId}
              value={name}
              required
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="j5-field">
            <label htmlFor={teamId}>{t('templates.team')}</label>
            <input
              id={teamId}
              value={team}
              required
              onChange={(event) => setTeam(event.target.value)}
            />
          </div>
          {selected.content.parameterSchema.map((parameter) => (
            <ParameterInput
              key={parameter.parameterKey}
              parameter={parameter}
              value={values[parameter.parameterKey] ?? ''}
              onChange={(value) =>
                setValues((current) => ({ ...current, [parameter.parameterKey]: value }))
              }
            />
          ))}
          <Button type="submit" variant="primary" isDisabled={!name.trim() || !team.trim()}>
            {t('templates.submit')}
          </Button>
        </form>
      ) : null}
      {error ? (
        <p className="j5-status-error" role="alert">
          {errorMessage(error.code)}
        </p>
      ) : null}
    </section>
  );
}

export function TemplateUpgrade({
  api,
  snapshot,
  dirty,
  readOnly,
  onChanged,
}: {
  api: JourneyAuthoringApi;
  snapshot: JourneySnapshot;
  dirty: boolean;
  readOnly: boolean;
  onChanged: () => Promise<void>;
}) {
  const [proposal, setProposal] = useState<JourneyTemplateUpgradeProposalV1 | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, JourneyTemplateConflictResolution>>(
    {},
  );
  const { t } = useTranslation('journeys');
  const [error, setError] = useState<{ code?: string } | null>(null);
  const [applied, setApplied] = useState<number | null>(null);
  const notices = snapshot.templateNotices;
  // after a successful apply the notice disappears, but the result must still be announced to the user
  if (notices.length === 0 && applied === null) return null;
  const update = notices.find((notice) => notice.kind === 'UPDATE_AVAILABLE');
  const { head } = snapshot;

  const check = async () => {
    if (!update) return;
    setError(null);
    setApplied(null);
    try {
      setProposal(
        await api.checkUpgrade(head.journeyId, {
          draftRevision: head.currentDraftRevision,
          draftDigest: head.currentDraftDigest,
          targetVersion: update.latestVersion,
        }),
      );
      setResolutions({});
    } catch (failure) {
      setError({ code: failure instanceof JourneyAuthoringApiError ? failure.code : undefined });
    }
  };

  const apply = async () => {
    if (!proposal) return;
    setError(null);
    try {
      await api.applyUpgrade(
        head.journeyId,
        {
          targetVersion: proposal.toVersion,
          expectedHeadVersion: head.version,
          expectedDraftRevision: head.currentDraftRevision,
          expectedDraftDigest: head.currentDraftDigest,
          proposalDigest: proposal.proposalDigest,
          conflictDigest: proposal.conflictDigest,
          resolutions,
        },
        `upgrade-${proposal.proposalDigest.slice(0, 16)}-${head.currentDraftRevision}`,
      );
      setProposal(null);
      setApplied(proposal.toVersion);
      await onChanged();
    } catch (failure) {
      setError({ code: failure instanceof JourneyAuthoringApiError ? failure.code : undefined });
    }
  };

  const unresolved = proposal
    ? proposal.conflicts.some(
        (conflict) => BLOCKING.has(conflict.kind) || !resolutions[conflict.conflictId],
      )
    : true;

  return (
    <section className="j5-panel" aria-labelledby="j5-upgrade-heading">
      <h2 id="j5-upgrade-heading">{t('upgrade.heading')}</h2>
      <ul>
        {notices.map((notice) => (
          <li key={notice.kind}>
            {notice.kind === 'UPDATE_AVAILABLE'
              ? t('upgrade.updateAvailable', {
                  latest: notice.latestVersion,
                  current: notice.source.version,
                })
              : t('upgrade.sourceDeprecated')}
          </li>
        ))}
      </ul>
      {update && !readOnly ? (
        <Button isDisabled={dirty} onPress={() => void check()}>
          {t('upgrade.check')}
        </Button>
      ) : null}
      {proposal ? (
        <div className="j5-upgrade">
          <p>
            {t('upgrade.summary', {
              from: proposal.fromVersion,
              to: proposal.toVersion,
              conflicts: proposal.conflicts.length,
            })}
          </p>
          {proposal.conflicts.map((conflict) => (
            <fieldset key={conflict.conflictId}>
              <legend>
                {conflict.kind}
                {conflict.nodeId ? ` · ${conflict.nodeId}` : ''}
                {conflict.field ? ` · ${conflict.field}` : ''}
              </legend>
              {BLOCKING.has(conflict.kind) ? (
                <p className="j5-status-error">{t('upgrade.blocking')}</p>
              ) : (
                (['KEEP_LOCAL', 'TAKE_TEMPLATE'] as const).map((choice) => (
                  <label key={choice} className="j5-radio">
                    <input
                      type="radio"
                      name={conflict.conflictId}
                      checked={resolutions[conflict.conflictId] === choice}
                      onChange={() =>
                        setResolutions((current) => ({ ...current, [conflict.conflictId]: choice }))
                      }
                    />
                    {choice === 'KEEP_LOCAL' ? t('upgrade.keepLocal') : t('upgrade.takeTemplate')}
                  </label>
                ))
              )}
            </fieldset>
          ))}
          <Button variant="primary" isDisabled={unresolved} onPress={() => void apply()}>
            {t('upgrade.apply')}
          </Button>
        </div>
      ) : null}
      <p className="j5-live" role="status" aria-live="polite">
        {applied === null ? '' : t('upgrade.applied', { version: applied })}
      </p>
      {error ? (
        <p className="j5-status-error" role="alert">
          {errorMessage(error.code)}
        </p>
      ) : null}
    </section>
  );
}
