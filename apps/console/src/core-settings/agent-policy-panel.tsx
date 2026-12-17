/**
 * #1325 (AM4) the work rules of the tenant's Agents, above the Not Ready reasons they belong with.
 * It loads and saves on its own: a failure here leaves the list below usable, and the other way round.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Checkbox, Select } from '@d-contact/ui-react';
import { CoreApiError, type AgentPolicyApi, type AgentPolicyView } from './api.js';

type Status =
  | 'LOADING'
  | 'LOAD_FAILED'
  | 'READY'
  | 'SAVING'
  | 'SAVED'
  | 'CONFLICT'
  | 'ACCESS_DENIED'
  | 'FAILED';

const OFF = 'OFF';
const LIMITS = Array.from({ length: 10 }, (_, index) => index + 1);
const keyOf = (view: AgentPolicyView | undefined) =>
  view?.policy.missedOfferLimit ? String(view.policy.missedOfferLimit) : OFF;
const reasonOf = (view: AgentPolicyView | undefined) => view?.policy.notReadyReasonRequired ?? true;

export function AgentPolicyPanel({
  api,
  onDirtyChange,
}: {
  api: AgentPolicyApi;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t, i18n } = useTranslation('coreSettings');
  const [saved, setSaved] = useState<AgentPolicyView>();
  const [draft, setDraft] = useState(OFF);
  const [reasonRequired, setReasonRequired] = useState(true);
  const [status, setStatus] = useState<Status>('LOADING');
  const statusRef = useRef<HTMLDivElement>(null);
  // a read that answers after a newer one, or after a save, must not replace what is shown
  const generation = useRef(0);
  const dirty =
    saved !== undefined && (draft !== keyOf(saved) || reasonRequired !== reasonOf(saved));

  const focusStatus = () => window.requestAnimationFrame(() => statusRef.current?.focus());
  const show = (view: AgentPolicyView) => {
    setSaved(view);
    setDraft(keyOf(view));
    setReasonRequired(reasonOf(view));
  };
  /** `asked` = a button brought us here and goes away: the result takes the focus */
  const load = async (asked = false) => {
    const run = (generation.current += 1);
    setStatus('LOADING');
    try {
      const view = await api.read();
      if (run !== generation.current) return;
      show(view);
      setStatus('READY');
      if (asked) focusStatus();
    } catch (error) {
      if (run !== generation.current) return;
      setStatus(
        error instanceof CoreApiError && error.status === 403 ? 'ACCESS_DENIED' : 'LOAD_FAILED',
      );
      if (asked) focusStatus();
    }
  };
  useEffect(() => {
    void load();
    return () => {
      generation.current += 1;
    };
    // the page remounts this panel for another sign-in
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const save = async () => {
    if (!saved) return;
    generation.current += 1;
    setStatus('SAVING');
    try {
      show(
        await api.save({
          expectedRevision: saved.policy.revision,
          missedOfferLimit: draft === OFF ? null : Number(draft),
          notReadyReasonRequired: reasonRequired,
        }),
      );
      setStatus('SAVED');
    } catch (error) {
      setStatus(
        error instanceof CoreApiError && error.code === 'REVISION_CONFLICT'
          ? 'CONFLICT'
          : error instanceof CoreApiError && error.status === 403
            ? 'ACCESS_DENIED'
            : 'FAILED',
      );
    }
    focusStatus();
  };

  const options = [
    { id: OFF, label: t('agentPolicy.missedOffers.off') },
    ...LIMITS.map((count) => ({
      id: String(count),
      label: t('agentPolicy.missedOffers.times', { count }),
    })),
  ];
  const savedAt = saved?.lastSaved
    ? t(saved.lastSaved.byName ? 'agentPolicy.savedBy' : 'agentPolicy.savedAt', {
        name: saved.lastSaved.byName ?? '',
        time: new Intl.DateTimeFormat(i18n.language === 'en' ? 'en-GB' : 'th-TH', {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(saved.lastSaved.at)),
      })
    : undefined;
  const busy = status === 'LOADING' || status === 'SAVING';
  const problem =
    status === 'CONFLICT' ||
    status === 'FAILED' ||
    status === 'LOAD_FAILED' ||
    status === 'ACCESS_DENIED';
  // the first load already takes the room of the form, so the list below does not move
  const form = saved ? saved.canEdit : status === 'LOADING';

  return (
    <section
      className="core-settings__panel agent-policy"
      aria-labelledby="agent-policy-heading"
      aria-busy={busy}
    >
      <h2 id="agent-policy-heading">{t('agentPolicy.title')}</h2>
      <p>{t('agentPolicy.intro')}</p>
      {form ? (
        <Select
          label={t('agentPolicy.missedOffers.label')}
          description={t('agentPolicy.missedOffers.hint')}
          options={options}
          selectedKey={saved ? draft : null}
          placeholder={t('agentPolicy.status.LOADING')}
          isDisabled={busy || status === 'ACCESS_DENIED'}
          onSelectionChange={(key) => {
            setDraft(String(key));
            if (status !== 'CONFLICT') setStatus('READY');
          }}
        />
      ) : saved ? (
        <dl className="agent-policy__reading">
          <dt>{t('agentPolicy.missedOffers.label')}</dt>
          <dd>{options.find((option) => option.id === draft)?.label}</dd>
          <dt>{t('agentPolicy.reason.label')}</dt>
          <dd>
            {t(reasonRequired ? 'agentPolicy.reason.required' : 'agentPolicy.reason.optional')}
          </dd>
        </dl>
      ) : null}
      {form ? (
        // shown while loading too (disabled), so nothing moves when the rules arrive
        <Checkbox
          isSelected={reasonRequired}
          isDisabled={!saved || busy || status === 'ACCESS_DENIED'}
          onChange={(value) => {
            setReasonRequired(value);
            if (status !== 'CONFLICT') setStatus('READY');
          }}
        >
          {t('agentPolicy.reason.check')}
        </Checkbox>
      ) : null}
      <div
        ref={statusRef}
        tabIndex={-1}
        role={problem ? 'alert' : 'status'}
        className={`core-settings__status${problem ? ' agent-policy__problem' : status === 'SAVED' ? ' agent-policy__saved' : ''}`}
      >
        {problem ? <span aria-hidden="true">! </span> : null}
        {status === 'SAVED' ? <span aria-hidden="true">✓ </span> : null}
        {status === 'READY' ? (savedAt ?? '') : t(`agentPolicy.status.${status}`)}
      </div>
      {saved && !saved.canEdit ? <p>{t('readOnly')}</p> : null}
      {form || status === 'LOAD_FAILED' ? (
        <div className="core-settings__actions">
          {status === 'CONFLICT' || status === 'LOAD_FAILED' ? (
            <Button onPress={() => void load(true)}>
              {t(status === 'CONFLICT' ? 'loadLatest' : 'retry')}
            </Button>
          ) : (
            <>
              <Button
                variant="primary"
                isDisabled={!dirty || busy || status === 'ACCESS_DENIED'}
                onPress={() => void save()}
              >
                {t('agentPolicy.save')}
              </Button>
              <Button
                variant="ghost"
                isDisabled={!dirty || busy || status === 'ACCESS_DENIED'}
                onPress={() => {
                  setDraft(keyOf(saved));
                  setReasonRequired(reasonOf(saved));
                  setStatus('READY');
                  focusStatus();
                }}
              >
                {t('agentPolicy.cancel')}
              </Button>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
