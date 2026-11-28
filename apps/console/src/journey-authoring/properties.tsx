/**
 * J5.6 (#344): typed properties of the selected node and Journey-level settings
 *
 * text fields commit on blur/Enter so one undo is one field edit, not one character
 * entered values are checked only for basic shape to tell the user immediately — real correctness is decided by server validate/compile
 */
import { useEffect, useId, useState } from 'react';
import type { AuthoringDocumentV1 } from '@d-contact/cxa-contracts';
import { useTranslation } from '@d-contact/i18n/react';
import { Select } from '@d-contact/ui-react';
import {
  CONFIG_FIELDS,
  NODE_LABELS,
  nodeTitle,
  nodeTypeOf,
  type AuthoringCommand,
  type ConfigFieldSpec,
  type SettingKey,
} from './model.js';
import {
  ANY_OUTCOME_CODE,
  LoadingPicker,
  OptionsUnavailableNotice,
  REFERENCE_KEYS,
  choiceLabel,
  requiredLabel,
  usePickerChoices,
  type Choice,
} from './pickers.js';

/**
 * a value the user cannot change here (read-only mode, or a fixed config value): shown as a read-only text field
 * so it keeps readable contrast and stays focusable, unlike a disabled Select
 */
export function ReadOnlyValue({ label, value }: { label: string; value: string }) {
  const inputId = useId();
  return (
    <div className="j5-field">
      <label htmlFor={inputId}>{label}</label>
      <input id={inputId} type="text" value={value} readOnly />
    </div>
  );
}

function CommitField({
  label,
  value,
  kind,
  required,
  readOnly,
  description,
  onCommit,
}: {
  label: string;
  value: string;
  kind: 'text' | 'number' | 'json';
  required: boolean;
  readOnly: boolean;
  description?: string;
  onCommit: (raw: string) => string | null;
}) {
  const inputId = useId();
  const hintId = useId();
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value]);
  const commit = () => {
    if (draft === value) return;
    setError(onCommit(draft));
  };
  const describedBy = [description ? `${hintId}-d` : null, error ? `${hintId}-e` : null]
    .filter(Boolean)
    .join(' ');
  const common = {
    id: inputId,
    value: draft,
    readOnly,
    required,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy || undefined,
    onBlur: commit,
  } as const;
  return (
    <div className="j5-field">
      <label htmlFor={inputId}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      {kind === 'json' ? (
        <textarea {...common} rows={6} onChange={(event) => setDraft(event.target.value)} />
      ) : (
        <input
          {...common}
          type="text"
          inputMode={kind === 'number' ? 'numeric' : undefined}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
          }}
        />
      )}
      {description ? (
        <small id={`${hintId}-d`} className="j5-help">
          {description}
        </small>
      ) : null}
      {error ? (
        <small id={`${hintId}-e`} className="j5-field-error">
          {error}
        </small>
      ) : null}
    </div>
  );
}

/** #1071: a picker over a known list of references; the saved value stays visible even when no longer offered */
function PickerField({
  label,
  choices,
  value,
  required,
  readOnly,
  onChange,
}: {
  label: string;
  choices: readonly Choice[];
  value: string;
  required: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation('journeys');
  if (readOnly) {
    return (
      <ReadOnlyValue
        label={label}
        value={value ? (choiceLabel(choices, value) ?? value) : t('common.none')}
      />
    );
  }
  return (
    <Select
      className="j5-field j5-picker"
      label={requiredLabel(label, required)}
      placeholder={t('picker.choose')}
      isRequired={required}
      options={[...choices]}
      selectedKey={value || null}
      onSelectionChange={(key) => {
        if (key !== null) onChange(String(key));
      }}
    />
  );
}

function ConfigField({
  spec,
  value,
  config,
  readOnly,
  onChange,
}: {
  spec: ConfigFieldSpec;
  value: unknown;
  /** the whole node config — a picker may depend on a sibling field (outcome code on outcome type) */
  config: Record<string, unknown>;
  readOnly: boolean;
  onChange: (value: unknown) => void;
}) {
  const { t } = useTranslation('journeys');
  const pickers = usePickerChoices();
  const current = typeof value === 'string' ? value : '';
  if (spec.key === 'outcomeCode') {
    const choices = pickers.outcomeCodeChoices(String(config.outcomeType ?? ''));
    return (
      <PickerField
        label={spec.label}
        choices={pickers.withCurrent(choices, current)}
        value={current || ANY_OUTCOME_CODE}
        required={false}
        readOnly={readOnly}
        onChange={(next) => onChange(next === ANY_OUTCOME_CODE ? undefined : next)}
      />
    );
  }
  const reference = spec.kind === 'opaque' && REFERENCE_KEYS.has(spec.key);
  if (reference && !readOnly && pickers.state.status === 'loading') {
    return <LoadingPicker label={spec.label} required={spec.required} />;
  }
  const references = reference ? pickers.referenceChoices(spec.key) : null;
  if (references) {
    return (
      <PickerField
        label={spec.label}
        choices={pickers.withCurrent(references, current)}
        value={current}
        required={spec.required}
        readOnly={readOnly}
        onChange={onChange}
      />
    );
  }
  if (spec.kind === 'select' || spec.kind === 'fixed') {
    // the code stays the fallback so an option without a catalog entry is still shown
    const optionLabel = (option: string) =>
      t(`option.${spec.key}.${option}`, { defaultValue: option });
    if (readOnly || spec.kind === 'fixed') {
      const current = value === undefined || value === null ? '' : String(value);
      return (
        <ReadOnlyValue
          label={spec.label}
          value={current ? optionLabel(current) : t('common.none')}
        />
      );
    }
    return (
      <Select
        className="j5-field"
        label={spec.label}
        options={(spec.options ?? []).map((option) => ({ id: option, label: optionLabel(option) }))}
        selectedKey={value === undefined || value === null || value === '' ? null : String(value)}
        onSelectionChange={(key) => {
          if (key !== null) onChange(String(key));
        }}
      />
    );
  }
  if (spec.kind === 'expression') {
    return (
      <CommitField
        label={spec.label}
        kind="json"
        required={spec.required}
        readOnly={readOnly}
        description={spec.description}
        value={JSON.stringify(value ?? null, null, 2)}
        onCommit={(raw) => {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
              return t('properties.mustBeObject');
            onChange(parsed);
            return null;
          } catch {
            return t('properties.invalidJson');
          }
        }}
      />
    );
  }
  const numeric = spec.kind === 'positive' || spec.kind === 'nonNegative';
  return (
    <CommitField
      label={spec.label}
      kind={numeric ? 'number' : 'text'}
      required={spec.required}
      readOnly={readOnly}
      description={spec.description}
      value={value === undefined ? '' : String(value)}
      onCommit={(raw) => {
        const text = raw.trim();
        if (!text) {
          if (spec.required) return t('properties.required');
          onChange(undefined);
          return null;
        }
        if (numeric) {
          const number = Number(text);
          if (!Number.isFinite(number) || (spec.kind === 'positive' ? number <= 0 : number < 0))
            return spec.kind === 'positive'
              ? t('properties.positive')
              : t('properties.nonNegative');
          onChange(number);
          return null;
        }
        if (spec.kind === 'opaque' && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(text))
          return t('properties.opaque');
        onChange(text);
        return null;
      }}
    />
  );
}

export function NodeProperties({
  document,
  nodeId,
  readOnly,
  onCommand,
}: {
  document: AuthoringDocumentV1;
  nodeId: string;
  readOnly: boolean;
  onCommand: (command: AuthoringCommand) => void;
}) {
  const { t } = useTranslation('journeys');
  const { state: optionsState } = usePickerChoices();
  const type = nodeTypeOf(document, nodeId);
  if (!type) return null;
  const node =
    document.trigger.nodeId === nodeId
      ? document.trigger
      : document.nodes.find((entry) => entry.nodeId === nodeId)!;
  if (type === 'UNSUPPORTED') {
    return (
      <div className="j5-readonly-note">
        <p>{t('properties.unsupported')}</p>
      </div>
    );
  }
  const config = (node as { config: Record<string, unknown> }).config;
  const hasReference = CONFIG_FIELDS[type].some((spec) => REFERENCE_KEYS.has(spec.key));
  return (
    <div className="j5-properties">
      <p className="j5-eyebrow">{NODE_LABELS[type]}</p>
      {hasReference && !readOnly && optionsState.status === 'failed' ? (
        <OptionsUnavailableNotice message={t('picker.referencesUnavailable')} />
      ) : null}
      <CommitField
        label={t('properties.displayName')}
        kind="text"
        required={false}
        readOnly={readOnly}
        value={(node as { label?: string }).label ?? ''}
        onCommit={(raw) => {
          onCommand({ kind: 'SET_LABEL', nodeId, label: raw });
          return null;
        }}
      />
      {CONFIG_FIELDS[type].map((spec) => (
        <ConfigField
          key={`${nodeId}-${spec.key}`}
          spec={spec}
          value={config[spec.key]}
          config={config}
          readOnly={readOnly}
          onChange={(value) => onCommand({ kind: 'SET_CONFIG', nodeId, key: spec.key, value })}
        />
      ))}
      <p className="j5-help">{t('properties.nodeId', { id: nodeId })}</p>
      <p className="j5-sr">{t('properties.editing', { title: nodeTitle(document, nodeId) })}</p>
    </div>
  );
}

export function JourneySettings({
  document,
  readOnly,
  onCommand,
}: {
  document: AuthoringDocumentV1;
  readOnly: boolean;
  onCommand: (command: AuthoringCommand) => void;
}) {
  const { t } = useTranslation('journeys');
  const settings = document.settings;
  const text = (key: SettingKey, label: string, value: string, description?: string) => (
    <CommitField
      label={label}
      kind="text"
      required
      readOnly={readOnly}
      value={value}
      description={description}
      onCommit={(raw) => {
        if (!raw.trim()) return t('properties.required');
        onCommand({ kind: 'SET_SETTING', key, value: raw.trim() });
        return null;
      }}
    />
  );
  return (
    <div className="j5-properties">
      {text('name', t('properties.name'), settings.name)}
      {text('purpose', t('properties.purpose'), settings.purpose)}
      {text('senderIdentityId', t('properties.sender'), settings.senderIdentityId)}
      {text('goalEventType', t('properties.goal'), settings.goal.eventType)}
      <CommitField
        label={t('properties.maxDuration')}
        kind="number"
        required
        readOnly={readOnly}
        value={String(settings.maxDurationDays)}
        onCommit={(raw) => {
          const days = Number(raw.trim());
          if (!Number.isInteger(days) || days < 1) return t('properties.maxDurationInvalid');
          onCommand({ kind: 'SET_SETTING', key: 'maxDurationDays', value: days });
          return null;
        }}
      />
    </div>
  );
}
