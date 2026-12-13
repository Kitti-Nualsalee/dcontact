/**
 * #1184 U4: the catalogs of the pages both apps show — each host spreads them into its own resources,
 * like the `ui` namespace of `@d-contact/ui-react` (CSS-free subpath, so Node tests can import it)
 */
import casesEn from './locales/en/cases.json' with { type: 'json' };
import casesTh from './locales/th/cases.json' with { type: 'json' };
import historyEn from './locales/en/history.json' with { type: 'json' };
import historyTh from './locales/th/history.json' with { type: 'json' };
import qualityEn from './locales/en/quality.json' with { type: 'json' };
import qualityTh from './locales/th/quality.json' with { type: 'json' };
import recordingsEn from './locales/en/recordings.json' with { type: 'json' };
import recordingsTh from './locales/th/recordings.json' with { type: 'json' };
import teamHistoryEn from './locales/en/team-history.json' with { type: 'json' };
import teamHistoryTh from './locales/th/team-history.json' with { type: 'json' };
import wfmEn from './locales/en/wfm.json' with { type: 'json' };
import wfmTh from './locales/th/wfm.json' with { type: 'json' };
import outboundEn from './locales/en/outbound.json' with { type: 'json' };
import outboundTh from './locales/th/outbound.json' with { type: 'json' };

export const agentPagesResources = {
  th: {
    history: historyTh,
    cases: casesTh,
    quality: qualityTh,
    recordings: recordingsTh,
    teamHistory: teamHistoryTh,
    wfm: wfmTh,
    outbound: outboundTh,
  },
  en: {
    history: historyEn,
    cases: casesEn,
    quality: qualityEn,
    recordings: recordingsEn,
    teamHistory: teamHistoryEn,
    wfm: wfmEn,
    outbound: outboundEn,
  },
} as const;
