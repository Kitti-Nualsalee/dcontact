/**
 * #1184 U4: the catalogs of the pages both apps show — each host spreads them into its own resources,
 * like the `ui` namespace of `@d-contact/ui-react` (CSS-free subpath, so Node tests can import it)
 */
import historyEn from './locales/en/history.json' with { type: 'json' };
import historyTh from './locales/th/history.json' with { type: 'json' };

export const agentPagesResources = {
  th: { history: historyTh },
  en: { history: historyEn },
} as const;
