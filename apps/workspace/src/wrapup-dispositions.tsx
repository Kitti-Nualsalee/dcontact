import { useEffect, useRef, useState, type Ref } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import type { DispositionChoices } from './agent-api.js';
import { dispositionName, effectiveChoice, groupChoices, usesButtons } from './wrapup-choice.js';

export type ChoicesState =
  { status: 'loading' } | { status: 'legacy' } | { status: 'ready'; choices: DispositionChoices };

/**
 * Loads the choices of one piece of work. No endpoint (flag off) or any failure means legacy:
 * the two fixed outcomes and the old body.
 */
export function useDispositionChoices(
  load: ((interactionId: string) => Promise<DispositionChoices | null>) | undefined,
  interactionId: string | undefined,
): { state: ChoicesState; reload(): void } {
  const [token, setToken] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const enabled = Boolean(load);
  const [loaded, setLoaded] = useState<{ key: string; state: ChoicesState }>();
  const key = interactionId ? `${interactionId}:${token}` : undefined;
  useEffect(() => {
    const loader = loadRef.current;
    if (!enabled || !loader || !interactionId || !key) return;
    let current = true;
    void loader(interactionId).then(
      (choices) => {
        if (current)
          setLoaded({ key, state: choices ? { status: 'ready', choices } : { status: 'legacy' } });
      },
      () => {
        if (current) setLoaded({ key, state: { status: 'legacy' } });
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, interactionId, key]);
  const state: ChoicesState = !enabled
    ? { status: 'legacy' }
    : loaded && loaded.key === key
      ? loaded.state
      : { status: 'loading' };
  return { state, reload: () => setToken((value) => value + 1) };
}

/** Choices of a set: toggle buttons when short and flat, else radio groups under category headings */
export function DispositionPicker({
  choices,
  selectedId,
  disabled,
  onSelect,
  firstRef,
  idPrefix,
}: {
  choices: DispositionChoices;
  selectedId: string | undefined;
  disabled: boolean;
  onSelect(id: string): void;
  firstRef?: Ref<HTMLButtonElement & HTMLInputElement>;
  idPrefix: string;
}) {
  const { t } = useTranslation('workspace');
  const { locale } = useLocale();
  const shown = effectiveChoice(choices, selectedId);
  const optionalDefault =
    !choices.required && choices.defaultDispositionId && !selectedId ? shown : undefined;
  const hint = optionalDefault ? (
    <p className="aw-disposition-hint" role="status">
      {t('wrapup.dispositionDefault', { name: dispositionName(optionalDefault.name, locale) })}
    </p>
  ) : null;
  if (usesButtons(choices))
    return (
      <>
        <div className="aw-segmented" role="group" aria-label={t('wrapup.choose')}>
          {choices.dispositions.map((item, index) => (
            <button
              key={item.id}
              ref={index === 0 ? firstRef : undefined}
              type="button"
              aria-pressed={shown?.id === item.id}
              disabled={disabled}
              onClick={() => onSelect(item.id)}
            >
              {dispositionName(item.name, locale)}
            </button>
          ))}
        </div>
        {hint}
      </>
    );
  let first = true;
  return (
    <>
      <div className="aw-disposition-list" role="group" aria-label={t('wrapup.choose')}>
        {groupChoices(choices).map((group, groupIndex) => (
          <fieldset key={group.category ?? `none-${groupIndex}`} disabled={disabled}>
            <legend>{group.category ?? t('wrapup.categoryOther')}</legend>
            {group.items.map((item) => {
              const id = `${idPrefix}-${item.id}`;
              const isFirst = first;
              first = false;
              return (
                <label key={item.id} htmlFor={id}>
                  <input
                    id={id}
                    ref={isFirst ? firstRef : undefined}
                    type="radio"
                    name={`${idPrefix}-disposition`}
                    checked={shown?.id === item.id}
                    onChange={() => onSelect(item.id)}
                  />
                  <span>{dispositionName(item.name, locale)}</span>
                </label>
              );
            })}
          </fieldset>
        ))}
      </div>
      {hint}
    </>
  );
}
