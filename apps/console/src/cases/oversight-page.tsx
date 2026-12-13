/**
 * #1075: Admin/Supervisor open one case read-only from a link (a Journey run result). There is no case list for them
 * here; Back returns to where the link was opened.
 */
import { useTranslation } from '@d-contact/i18n/react';
import { hasConsoleHistory } from '../shell/console-navigation.js';
import { useShellTokens } from '../shell/tokens.js';
import { CaseDetailView } from '@d-contact/agent-pages';
import { parseCasesRoute, type CasesApi } from '@d-contact/agent-pages/model';
import '@d-contact/agent-pages/cases.css';

/** the Journeys page of the same tenant — where the case links come from */
function journeysHref(): string {
  const current = new URL(window.location.href);
  const journeys = new URL(current.pathname, current.origin);
  journeys.searchParams.set('view', 'journeys');
  const tenant = current.searchParams.get('tenant');
  if (tenant) journeys.searchParams.set('tenant', tenant);
  return journeys.pathname + journeys.search;
}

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
    // back only when the case was reached inside this Console; a pasted link or a new tab goes to Journeys instead
    if (hasConsoleHistory()) {
      window.history.back();
      return;
    }
    window.location.assign(journeysHref());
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
          <p>
            <a href={journeysHref()}>{t('oversight.toJourneys')}</a>
          </p>
        </section>
      )}
    </main>
  );
}
