/**
 * #1075: Admin/Supervisor open one case read-only from a link (a Journey run result). There is no case list for them
 * here; Back returns to where the link was opened.
 */
import { useTranslation } from '@d-contact/i18n/react';
import { useShellTokens } from '../shell/tokens.js';
import type { CasesApi } from './api.js';
import { CaseDetailView } from './case-detail.js';
import { parseCasesRoute } from './model.js';
import './cases.css';

export function OversightCasePage({
  api,
  viewerUserId,
  onSignIn,
}: {
  api: CasesApi;
  viewerUserId: string;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('cases');
  const ready = useShellTokens();
  const caseId = parseCasesRoute(new URL(window.location.href)).caseId;
  if (!ready) return null;
  const back = () => {
    if (window.history.length > 1) {
      window.history.back();
      return;
    }
    // opened in a new tab: there is no page to go back to, so go to the Journeys page of the same tenant
    const current = new URL(window.location.href);
    const journeys = new URL(current.pathname, current.origin);
    journeys.searchParams.set('view', 'journeys');
    const tenant = current.searchParams.get('tenant');
    if (tenant) journeys.searchParams.set('tenant', tenant);
    window.location.assign(journeys);
  };
  return (
    <main className="cs-root">
      {caseId ? (
        <CaseDetailView
          key={caseId}
          api={api}
          caseId={caseId}
          viewerUserId={viewerUserId}
          onBack={back}
          onSignIn={onSignIn}
          readOnly
        />
      ) : (
        <section className="cs-card cs-state" role="status">
          <h1>{t('oversight.noCaseTitle')}</h1>
          <p className="cs-muted">{t('oversight.noCaseCopy')}</p>
        </section>
      )}
    </main>
  );
}
