/**
 * #1340 (B1): Integrations › CRM page for calls — the https URL D-Phone desktop opens in the browser when an Agent
 * answers (or when the call rings). Admin only; the API checks the role and the template on every request.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Badge, Button, Select, TextField, toastQueue } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import { CRM_URL_OPEN_ON, type CrmUrlOpenOn } from '@d-contact/shared/src/crm-url.js';
import { useShellTokens } from '../shell/tokens.js';
import { CrmUrlApiError, type CrmUrlApi, type CrmUrlView } from './api.js';
import { CRM_URL_VARIABLES, previewCrmUrl } from './model.js';
import './crm-url.css';

type Failure = 'SIGNED_OUT' | 'FORBIDDEN' | 'UNAVAILABLE' | 'UNKNOWN';
/** codes built at run time cannot be checked against the catalog type */
type LooseText = (key: string, options?: Record<string, unknown>) => string;
const TOAST_MS = 5000;

function failureOf(error: unknown): Failure {
  if (!(error instanceof CrmUrlApiError)) return 'UNKNOWN';
  if (error.status === 401) return 'SIGNED_OUT';
  if (error.status === 403) return 'FORBIDDEN';
  // the route exists only where the deployment turned the page on
  return error.status === 404 ? 'UNAVAILABLE' : 'UNKNOWN';
}

export function CrmUrlPage({ api, onSignIn }: { api: CrmUrlApi; onSignIn?: () => void }) {
  const { t, i18n } = useTranslation('crmUrl');
  const tx = t as unknown as LooseText;
  const ready = useShellTokens();
  const heading = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const [data, setData] = useState<CrmUrlView>();
  const [failure, setFailure] = useState<Failure>();
  const [round, setRound] = useState(0);
  const [template, setTemplate] = useState('');
  const [openOn, setOpenOn] = useState<CrmUrlOpenOn>('ANSWERED');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ code: string; reason?: string; field?: string }>();

  const show = (view: CrmUrlView) => {
    setData(view);
    setTemplate(view.settings.urlTemplate);
    setOpenOn(view.settings.openOn);
  };
  useEffect(() => {
    const controller = new AbortController();
    setFailure(undefined);
    api.read(controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) show(next);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFailure(failureOf(error));
      },
    );
    return () => controller.abort();
  }, [api, round]);

  const preview = previewCrmUrl(template);
  const dirty =
    !!data && (template.trim() !== data.settings.urlTemplate || openOn !== data.settings.openOn);
  const format = new Intl.DateTimeFormat(i18n.language === 'en' ? 'en-GB' : 'th-TH', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!data || saving) return;
    if (preview.kind === 'invalid') {
      setProblem({ code: 'VALIDATION_FAILED', reason: preview.reason, field: 'urlTemplate' });
      window.requestAnimationFrame(() =>
        document.querySelector<HTMLInputElement>('[data-crm-field="urlTemplate"] input')?.focus(),
      );
      return;
    }
    setSaving(true);
    setProblem(undefined);
    api
      .save({
        expectedRevision: data.settings.revision,
        urlTemplate: template.trim(),
        openOn,
      })
      .then(
        (next) => {
          show(next);
          toastQueue.add(
            { title: t(next.settings.urlTemplate ? 'saved' : 'savedOff'), tone: 'success' },
            { timeout: TOAST_MS },
          );
        },
        (error: unknown) => {
          if (error instanceof CrmUrlApiError && error.status === 401) {
            setFailure('SIGNED_OUT');
            return;
          }
          const code =
            error instanceof CrmUrlApiError && error.code
              ? error.code
              : error instanceof CrmUrlApiError && error.status === 403
                ? 'FORBIDDEN'
                : 'UNKNOWN';
          setProblem({
            code,
            ...(error instanceof CrmUrlApiError && error.reason ? { reason: error.reason } : {}),
            ...(error instanceof CrmUrlApiError && error.field ? { field: error.field } : {}),
          });
          // a problem of the address is told at the field, so the keyboard goes there
          window.requestAnimationFrame(() =>
            error instanceof CrmUrlApiError && error.field === 'urlTemplate'
              ? document
                  .querySelector<HTMLInputElement>('[data-crm-field="urlTemplate"] input')
                  ?.focus()
              : status.current?.focus(),
          );
        },
      )
      .finally(() => setSaving(false));
  };

  const templateError =
    preview.kind === 'invalid'
      ? tx(`invalid.${preview.reason}`)
      : problem?.field === 'urlTemplate' && problem.reason
        ? tx(`invalid.${problem.reason}`, { defaultValue: t('errors.UNKNOWN') })
        : '';

  if (!ready)
    return (
      <main className="crm-root" aria-busy="true">
        <p className="crm-muted">{t('loading')}</p>
      </main>
    );

  return (
    <main className="crm-root">
      <header className="crm-head">
        <p className="crm-eyebrow">{t('eyebrow')}</p>
        <h1 ref={heading} tabIndex={-1}>
          {t('title')}
        </h1>
        <p className="crm-muted">{t('intro')}</p>
      </header>

      {failure ? (
        <section role="alert" className="crm-callout crm-callout-critical">
          <p>{t(`load.${failure}`)}</p>
          {failure === 'SIGNED_OUT' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          {failure === 'UNKNOWN' ? (
            <Button
              onPress={() => {
                heading.current?.focus();
                setRound((value) => value + 1);
              }}
            >
              {t('retry')}
            </Button>
          ) : null}
        </section>
      ) : null}

      {!data && !failure ? (
        <div className="crm-layout" aria-hidden="true">
          <div className="crm-skeleton crm-skeleton-form" />
          <div className="crm-skeleton crm-skeleton-help" />
        </div>
      ) : null}
      {data && !failure ? (
        <div className="crm-layout">
          <div className="crm-main">
            <section className="crm-card" aria-labelledby="crm-form-heading">
              <h2 id="crm-form-heading">{t('form.title')}</h2>
              <form className="crm-form" onSubmit={save} noValidate>
                <TextField
                  data-crm-field="urlTemplate"
                  label={t('fields.template')}
                  description={t('fields.templateHint')}
                  placeholder={t('fields.templatePlaceholder')}
                  inputMode="url"
                  autoComplete="off"
                  maxLength={1024}
                  value={template}
                  isInvalid={!!templateError}
                  errorMessage={templateError}
                  onChange={(value) => {
                    setTemplate(value);
                    setProblem(undefined);
                  }}
                />
                <Select
                  label={t('fields.openOn')}
                  options={CRM_URL_OPEN_ON.map((id) => ({ id, label: t(`openOn.${id}`) }))}
                  selectedKey={openOn}
                  onSelectionChange={(key) => setOpenOn(key as CrmUrlOpenOn)}
                />
                <div className="crm-actions">
                  <Button
                    type="submit"
                    variant="primary"
                    isDisabled={!dirty || saving || preview.kind === 'invalid'}
                  >
                    {t(saving ? 'saving' : 'save')}
                  </Button>
                  <Button
                    variant="ghost"
                    isDisabled={!dirty || saving}
                    onPress={() => {
                      show(data);
                      setProblem(undefined);
                    }}
                  >
                    {t('cancel')}
                  </Button>
                </div>
              </form>
              <p
                ref={status}
                tabIndex={-1}
                role={problem && problem.field !== 'urlTemplate' ? 'alert' : 'status'}
                className={problem && problem.field !== 'urlTemplate' ? 'crm-problem' : 'crm-muted'}
              >
                {problem && problem.field !== 'urlTemplate'
                  ? tx(`errors.${problem.code}`, { defaultValue: t('errors.UNKNOWN') })
                  : data.lastSaved
                    ? t(data.lastSaved.byName ? 'lastSavedBy' : 'lastSaved', {
                        name: data.lastSaved.byName ?? '',
                        time: format.format(new Date(data.lastSaved.at)),
                      })
                    : ''}
              </p>
              {problem?.code === 'REVISION_CONFLICT' ? (
                <p className="crm-muted">{t('conflictNote')}</p>
              ) : null}
              {problem?.code === 'REVISION_CONFLICT' ? (
                <Button className="crm-reload" onPress={() => setRound((value) => value + 1)}>
                  {t('loadLatest')}
                </Button>
              ) : null}
            </section>

            <section className="crm-card" aria-labelledby="crm-preview-heading">
              <h2 id="crm-preview-heading">{t('preview.title')}</h2>
              {preview.kind === 'empty' ? (
                <p className="crm-muted">{t('preview.off')}</p>
              ) : preview.kind === 'invalid' ? (
                <p className="crm-muted">{t('preview.invalid')}</p>
              ) : (
                <>
                  <p className="crm-muted">{t('preview.intro')}</p>
                  <p className="crm-url" data-testid="crm-preview-url">
                    {preview.url}
                  </p>
                  <p className="crm-muted">
                    <Badge tone="neutral">{t('preview.opensAt')}</Badge> {preview.origin}
                  </p>
                  {!preview.hiddenNumberOpens ? (
                    <p className="crm-muted">{t('preview.needsNumber')}</p>
                  ) : null}
                </>
              )}
            </section>
          </div>

          <aside className="crm-help" aria-labelledby="crm-help-heading">
            <h2 id="crm-help-heading">{t('help.title')}</h2>
            <ul>
              <li>{t('help.https')}</li>
              <li>{t('help.encoded')}</li>
              <li>{t('help.privacy')}</li>
              <li>{t('help.embedded')}</li>
              <li>{t('help.secrets')}</li>
              <li>{t('help.history')}</li>
            </ul>
            <h3>{t('help.variables')}</h3>
            <dl className="crm-variables">
              {CRM_URL_VARIABLES.map((name) => (
                <div key={name}>
                  <dt>
                    <code>{`{${name}}`}</code>
                  </dt>
                  <dd>{tx(`variables.${name}`)}</dd>
                </div>
              ))}
            </dl>
          </aside>
        </div>
      ) : null}
    </main>
  );
}
