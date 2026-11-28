/**
 * #1071: pickers for the reference fields of the authoring page (owner/target team, case type, routing, outcome code).
 *
 * - choices come from `GET /journey-authoring/options`, loaded once per page; the server still verifies every
 *   reference at instantiate/publish, so a picker is a UX aid only
 * - a value already saved but missing from the list (team closed, policy removed) stays visible as its own option
 * - when the list cannot be loaded (or is empty) the field falls back to the free-text input it replaced
 */
import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Select } from '@d-contact/ui-react';
import type { AuthoringOptions, JourneyAuthoringApi } from './api.js';
import { INTERACTION_OUTCOME_CODES } from './model.js';

export type AuthoringOptionsState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly options: AuthoringOptions }
  | { readonly status: 'failed' };

const AuthoringOptionsContext = createContext<AuthoringOptionsState>({ status: 'loading' });

export function AuthoringOptionsProvider({
  api,
  children,
}: {
  api: JourneyAuthoringApi;
  children: ReactNode;
}) {
  const [state, setState] = useState<AuthoringOptionsState>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    api.authoringOptions().then(
      (options) => {
        if (live) setState({ status: 'ready', options });
      },
      () => {
        if (live) setState({ status: 'failed' });
      },
    );
    return () => {
      live = false;
    };
  }, [api]);
  return (
    <AuthoringOptionsContext.Provider value={state}>{children}</AuthoringOptionsContext.Provider>
  );
}

export function useAuthoringOptions(): AuthoringOptionsState {
  return useContext(AuthoringOptionsContext);
}

export interface Choice {
  readonly id: string;
  readonly label: string;
}

/** sentinel for "any code" — a react-aria key cannot be '' */
export const ANY_OUTCOME_CODE = '__any-code__';

/** the label of the current value for read-only display */
export function choiceLabel(choices: readonly Choice[], current: string): string | undefined {
  return choices.find((choice) => choice.id === current)?.label;
}

/** choice builders bound to the current language and the loaded options */
export function usePickerChoices() {
  const { t } = useTranslation('journeys');
  const state = useAuthoringOptions();
  /** keeps a saved value that is no longer offered, so opening an old journey never drops it silently */
  const withCurrent = (choices: readonly Choice[], current: string): Choice[] =>
    !current || choices.some((choice) => choice.id === current)
      ? [...choices]
      : [...choices, { id: current, label: t('picker.notFound', { id: current }) }];
  /** choices for a reference config key — null keeps the free-text input (no picker for the key, or no list) */
  const referenceChoices = (key: string): Choice[] | null => {
    if (state.status !== 'ready') return null;
    const { options } = state;
    let choices: Choice[];
    switch (key) {
      case 'targetOwnerTeamId':
        choices = options.targetTeams.map((team) => ({ id: team.id, label: team.name }));
        break;
      case 'caseTypeId':
        choices = options.caseTypes.map((policy) => ({
          id: policy.policyRef,
          label: t('picker.caseType', { key: policy.caseTypeKey, ref: policy.policyRef }),
        }));
        break;
      case 'routingIntentRef':
        choices = options.routingPolicies.map((policy) => ({
          id: policy.policyRef,
          label: t('picker.routing', { ref: policy.policyRef, queue: policy.queueRef }),
        }));
        break;
      default:
        return null;
    }
    return choices.length > 0 ? choices : null;
  };
  const outcomeCodeChoices = (outcomeType: string): Choice[] => [
    { id: ANY_OUTCOME_CODE, label: t('picker.anyCode') },
    ...(INTERACTION_OUTCOME_CODES[outcomeType] ?? []).map((code) => ({
      id: code,
      label: t(`option.outcomeCode.${code}`, { defaultValue: code }),
    })),
  ];
  return { state, withCurrent, referenceChoices, outcomeCodeChoices };
}

/** owner team of a new journey — the teams the caller may edit in, or the team-id input as a fallback */
export function OwnerTeamField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation('journeys');
  const { state, withCurrent } = usePickerChoices();
  const inputId = useId();
  const hintId = useId();
  const teams = state.status === 'ready' ? state.options.ownerTeams : [];
  if (teams.length > 0) {
    return (
      <Select
        className="j5-field"
        label={t('picker.ownerTeam')}
        placeholder={t('picker.chooseTeam')}
        isRequired
        options={withCurrent(
          teams.map((team) => ({ id: team.id, label: team.name })),
          value,
        )}
        selectedKey={value || null}
        onSelectionChange={(key) => {
          if (key !== null) onChange(String(key));
        }}
      />
    );
  }
  return (
    <div className="j5-field">
      <label htmlFor={inputId}>{t('picker.ownerTeamId')}</label>
      <input
        id={inputId}
        value={value}
        required
        aria-describedby={state.status === 'failed' ? hintId : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {state.status === 'failed' ? (
        <p id={hintId} className="j5-help">
          {t('picker.unavailable')}
        </p>
      ) : null}
    </div>
  );
}
