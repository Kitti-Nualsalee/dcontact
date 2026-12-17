/**
 * #1325 (AM4) the work rules of the tenant's Agents, above the Not Ready reasons they belong with.
 * It loads and saves on its own: a failure here leaves the list below usable, and the other way round.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select } from '@d-contact/ui-react';
import { CoreApiError, type AgentPolicyApi, type AgentPolicyView } from './api.js';

type Status = 'LOADING' | 'READY' | 'SAVING' | 'SAVED' | 'CONFLICT' | 'ACCESS_DENIED' | 'FAILED';

const OFF = 'OFF';
const LIMITS = Array.from({ length: 10 }, (_, index) => index + 1);
const keyOf = (view: AgentPolicyView | undefined) =>
  view?.policy.missedOfferLimit ? String(view.policy.missedOfferLimit) : OFF;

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
  const [status, setStatus] = useState<Status>('LOADING');
  const statusRef = useRef<HTMLDivElement>(null);
  // a read that answers after a newer one, or after a save, must not replace what is shown
  const generation = useRef(0);
  const dirty = saved !== undefined && draft !== keyOf(saved);

  const show = (view: AgentPolicyView) => {
    setSaved(view);
    setDraft(keyOf(view));
  };
  const load = async () => {
    const run = (generation.current += 1);
    setStatus('LOADING');
    try {
      const view = await api.read();
      if (run !== generation.current) return;
      show(view);
      setStatus('READY');
    } catch (error) {
      if (run !== generation.current) return;
      setStatus(error instanceof CoreApiError && error.status === 403 ? 'ACCESS_DENIED' : 'FAILED');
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
  useEffect(() => {
    if (status === 'SAVED' || status === 'CONFLICT' || (status === 'FAILED' && saved))
      statusRef.current?.focus();
    // only a change of status moves the focus
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const save = async () => {
    if (!saved) return;
    generation.current += 1;
    setStatus('SAVING');
    try {
      show(
        await api.save({
          expectedRevision: saved.policy.revision,
          missedOfferLimit: draft === OFF ? null : Number(draft),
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
  const problem = status === 'CONFLICT' || status === 'FAILED' || status === 'ACCESS_DENIED';

  return (
    <section
      className="core-settings__panel agent-policy"
      aria-labelledby="agent-policy-heading"
      aria-busy={status === 'LOADING' || status === 'SAVING'}
    >
      <h2 id="agent-policy-heading">{t('agentPolicy.title')}</h2>
      <p>{t('agentPolicy.intro')}</p>
      {saved ? (
        saved.canEdit ? (
          <Select
            label={t('agentPolicy.missedOffers.label')}
            description={t('agentPolicy.missedOffers.hint')}
            options={options}
            selectedKey={draft}
            isDisabled={status === 'SAVING'}
            onSelectionChange={(key) => {
              setDraft(String(key));
              if (status !== 'CONFLICT') setStatus('READY');
            }}
          />
        ) : (
          <dl className="agent-policy__reading">
            <dt>{t('agentPolicy.missedOffers.label')}</dt>
            <dd>{options.find((option) => option.id === draft)?.label}</dd>
          </dl>
        )
      ) : null}
      <div
        ref={statusRef}
        tabIndex={-1}
        role={problem ? 'alert' : 'status'}
        className="core-settings__status"
      >
        {status === 'READY' ? (savedAt ?? '') : t(`agentPolicy.status.${status}`)}
      </div>
      {saved && !saved.canEdit ? <p>{t('readOnly')}</p> : null}
      {saved?.canEdit || status === 'FAILED' ? (
        <div className="core-settings__actions">
          {status === 'CONFLICT' || (status === 'FAILED' && !saved) ? (
            <Button onPress={() => void load()}>
              {t(status === 'CONFLICT' ? 'loadLatest' : 'retry')}
            </Button>
          ) : (
            <>
              <Button
                variant="primary"
                isDisabled={!dirty || status === 'SAVING'}
                onPress={() => void save()}
              >
                {t('agentPolicy.save')}
              </Button>
              <Button
                variant="ghost"
                isDisabled={!dirty || status === 'SAVING'}
                onPress={() => {
                  setDraft(keyOf(saved));
                  setStatus('READY');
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
