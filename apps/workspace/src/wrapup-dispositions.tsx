import { useEffect, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { Button } from '@d-contact/ui-react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import type { DispositionChoices } from './agent-api.js';
import {
  dispositionName,
  effectiveChoice,
  groupChoices,
  usesButtons,
  type ChoicesState,
} from './wrapup-choice.js';

const RETRY_MS = 15_000;

/** Loads the choices of one piece of work. Only a missing endpoint (flag off) means the two fixed outcomes. */
export function useDispositionChoices(
  load: ((interactionId: string) => Promise<DispositionChoices | null>) | undefined,
  interactionId: string | undefined,
): { state: ChoicesState; reload(): void } {
  const [token, setToken] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const enabled = Boolean(load);
  const [loaded, setLoaded] = useState<{ key: string; id: string; state: ChoicesState }>();
  const key = interactionId ? `${interactionId}:${token}` : undefined;
  useEffect(() => {
    const loader = loadRef.current;
    if (!enabled || !loader || !interactionId || !key) return;
    let current = true;
    void loader(interactionId).then(
      (choices) => {
        if (current)
          setLoaded({
            key,
            id: interactionId,
            state: choices ? { status: 'ready', choices } : { status: 'legacy' },
          });
      },
      () => {
        if (current) setLoaded({ key, id: interactionId, state: { status: 'error' } });
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, interactionId, key]);
  const previous =
    loaded && loaded.id === interactionId && loaded.state.status === 'ready'
      ? loaded.state.choices
      : undefined;
  const state: ChoicesState = !enabled
    ? { status: 'legacy' }
    : loaded && loaded.key === key
      ? loaded.state
      : { status: 'loading', previous };
  const failed = state.status === 'error';
  useEffect(() => {
    // work cannot be recorded without the choices, and a queue may close it after a time: keep trying
    if (!failed) return;
    const retry = window.setTimeout(() => setToken((value) => value + 1), RETRY_MS);
    return () => window.clearTimeout(retry);
  }, [failed, key]);
  return { state, reload: () => setToken((value) => value + 1) };
}

/** A grey block about the height of the real list while the first read is out */
export function DispositionSkeleton() {
  const { t } = useTranslation('workspace');
  return (
    <div className="aw-disposition-skeleton" role="status" aria-busy="true">
      <span className="aw-visually-hidden">{t('wrapup.dispositionLoading')}</span>
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
    </div>
  );
}

export function DispositionLoadError({ onRetry }: { onRetry(): void }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="aw-disposition-error">
      <p role="alert" className="aw-error">
        {t('wrapup.dispositionLoadFailed')}
      </p>
      <Button size="sm" onPress={onRetry}>
        {t('wrapup.dispositionRetry')}
      </Button>
    </div>
  );
}

/** What the form shows in place of the picker while choices are not ready, or null when the picker shows */
export function DispositionPlaceholder({
  state,
  onRetry,
}: {
  state: ChoicesState;
  onRetry(): void;
}) {
  if (state.status === 'error') return <DispositionLoadError onRetry={onRetry} />;
  if (state.status === 'loading' && !state.previous) return <DispositionSkeleton />;
  return null;
}

/** Choices of a set: radio buttons when short and flat, else radio groups under category headings */
export function DispositionPicker({
  choices,
  selectedId,
  disabled,
  onSelect,
  firstRef,
  idPrefix,
  notOffered,
}: {
  choices: DispositionChoices;
  selectedId: string | undefined;
  disabled: boolean;
  onSelect(id: string): void;
  firstRef?: Ref<HTMLButtonElement & HTMLInputElement>;
  idPrefix: string;
  /** the picked result was refused as no longer offered: the message sits under the group */
  notOffered?: boolean;
}) {
  const { t } = useTranslation('workspace');
  const { locale } = useLocale();
  const shown = effectiveChoice(choices, selectedId);
  const noticeId = `${idPrefix}-notice`;
  const optionalDefault =
    !choices.required && choices.defaultDispositionId && !selectedId ? shown : undefined;
  const notice = (
    <>
      {notOffered ? (
        <p id={noticeId} role="alert" className="aw-error">
          {t('dispositionNotOffered')}
        </p>
      ) : null}
      {optionalDefault ? (
        <p className="aw-disposition-hint" role="status">
          {t('wrapup.dispositionDefault', { name: dispositionName(optionalDefault.name, locale) })}
        </p>
      ) : null}
    </>
  );
  const describedBy = notOffered ? noticeId : undefined;
  if (usesButtons(choices)) {
    const items = choices.dispositions;
    const tabbable = shown?.id ?? items[0]?.id;
    const move = (event: KeyboardEvent<HTMLDivElement>) => {
      const keys: Record<string, number> = {
        ArrowRight: 1,
        ArrowDown: 1,
        ArrowLeft: -1,
        ArrowUp: -1,
      };
      const step = keys[event.key];
      if (!step || disabled) return;
      const index = items.findIndex((item) => item.id === tabbable);
      const next = items[(index + step + items.length) % items.length];
      if (!next) return;
      event.preventDefault();
      onSelect(next.id);
      const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button');
      buttons[items.indexOf(next)]?.focus();
    };
    return (
      <div className="aw-disposition">
        <div
          className="aw-segmented"
          role="radiogroup"
          aria-label={t('wrapup.choose')}
          aria-describedby={describedBy}
          onKeyDown={move}
        >
          {items.map((item, index) => (
            <button
              key={item.id}
              ref={index === 0 ? firstRef : undefined}
              type="button"
              role="radio"
              aria-checked={shown?.id === item.id}
              tabIndex={item.id === tabbable ? 0 : -1}
              disabled={disabled}
              onClick={() => onSelect(item.id)}
            >
              {dispositionName(item.name, locale)}
            </button>
          ))}
        </div>
        {notice}
      </div>
    );
  }
  let first = true;
  return (
    <div className="aw-disposition">
      <div
        className="aw-disposition-list"
        role="group"
        aria-label={t('wrapup.choose')}
        aria-describedby={describedBy}
      >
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
      {notice}
    </div>
  );
}
