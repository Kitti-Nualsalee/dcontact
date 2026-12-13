/**
 * #1071: pickers for the reference fields of the authoring page (owner/target team, case type, routing, outcome code).
 *
 * - choices come from `GET /journey-authoring/options`, loaded once per page; the server still verifies every
 *   reference at instantiate/publish, so a picker is a UX aid only
 * - a value already saved but missing from the list (team closed, policy removed) stays visible as its own option
 * - when the list cannot be loaded (or is empty) the field falls back to the free-text input it replaced
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select } from '@d-contact/ui-react';
import type { AuthoringOptions, JourneyAuthoringApi } from './api.js';
import { INTERACTION_OUTCOME_CODES } from './model.js';

export type AuthoringOptionsState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly options: AuthoringOptions }
  | { readonly status: 'failed' };

interface AuthoringOptionsValue {
  readonly state: AuthoringOptionsState;
  /** loads the lists again after a failure */
  readonly retry: () => void;
}

const AuthoringOptionsContext = createContext<AuthoringOptionsValue>({
  state: { status: 'loading' },
  retry: () => undefined,
});

function isAuthoringOptions(value: unknown): value is AuthoringOptions {
  if (typeof value !== 'object' || value === null) return false;
  const options = value as Record<string, unknown>;
  return (['ownerTeams', 'targetTeams', 'caseTypes', 'routingPolicies'] as const).every((key) =>
    Array.isArray(options[key]),
  );
}

export function AuthoringOptionsProvider({
  api,
  children,
}: {
  api: JourneyAuthoringApi;
  children: ReactNode;
}) {
  const [state, setState] = useState<AuthoringOptionsState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    api.authoringOptions().then(
      (options) => {
        // a body without the four lists (older server, proxy page) is a failed load, not a crash
        if (live)
          setState(
            isAuthoringOptions(options) ? { status: 'ready', options } : { status: 'failed' },
          );
      },
      () => {
        if (live) setState({ status: 'failed' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, attempt]);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const value = useMemo(() => ({ state, retry }), [state, retry]);
  return (
    <AuthoringOptionsContext.Provider value={value}>{children}</AuthoringOptionsContext.Provider>
  );
}

export function useAuthoringOptions(): AuthoringOptionsValue {
  return useContext(AuthoringOptionsContext);
}

/** config keys whose value is a reference the options can list */
export const REFERENCE_KEYS: ReadonlySet<string> = new Set([
  'targetOwnerTeamId',
  'caseTypeId',
  'routingIntentRef',
]);

/** a required field label — the marker is visual only, `isRequired` carries the semantics */
export function requiredLabel(label: string, required: boolean): ReactNode {
  return required ? (
    <>
      {label}
      <span aria-hidden="true"> *</span>
    </>
  ) : (
    label
  );
}

/** stands in for a picker while its list loads — same size and label, so nothing jumps or loses focus */
export function LoadingPicker({ label, required }: { label: string; required: boolean }) {
  const { t } = useTranslation('journeys');
  return (
    <Select
      className="j5-field j5-picker"
      label={requiredLabel(label, required)}
      placeholder={t('picker.loading')}
      isDisabled
      options={[]}
    />
  );
}

/** the lists could not load: say so once and offer to load them again */
export function OptionsUnavailableNotice({ id, message }: { id?: string; message: string }) {
  const { t } = useTranslation('journeys');
  const { retry } = useAuthoringOptions();
  return (
    <div className="j5-picker-notice" role="status">
      <p id={id} className="j5-help">
        {message}
      </p>
      <Button variant="secondary" onPress={retry}>
        {t('picker.retry')}
      </Button>
    </div>
  );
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
  const { state } = useAuthoringOptions();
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
  // a single team leaves nothing to choose — take it, the user can still see and change it
  const only = teams.length === 1 ? teams[0]!.id : null;
  useEffect(() => {
    if (only && !value) onChange(only);
  }, [only, value, onChange]);
  if (state.status === 'loading') {
    return <LoadingPicker label={t('picker.ownerTeam')} required />;
  }
  if (teams.length > 0) {
    return (
      <Select
        className="j5-field j5-picker"
        label={requiredLabel(t('picker.ownerTeam'), true)}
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
      <label htmlFor={inputId}>{requiredLabel(t('picker.ownerTeamId'), true)}</label>
      <input
        id={inputId}
        value={value}
        required
        aria-describedby={state.status === 'failed' ? hintId : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {state.status === 'failed' ? (
        <OptionsUnavailableNotice id={hintId} message={t('picker.unavailable')} />
      ) : null}
    </div>
  );
}
