/**
 * #1184 U4: the catalogs of the pages both apps show — each host spreads them into its own resources,
 * like the `ui` namespace of `@d-contact/ui-react` (CSS-free subpath, so Node tests can import it)
 */
import casesEn from './locales/en/cases.json' with { type: 'json' };
import casesTh from './locales/th/cases.json' with { type: 'json' };
import historyEn from './locales/en/history.json' with { type: 'json' };
import historyTh from './locales/th/history.json' with { type: 'json' };

export const agentPagesResources = {
  th: { history: historyTh, cases: casesTh },
  en: { history: historyEn, cases: casesEn },
} as const;
