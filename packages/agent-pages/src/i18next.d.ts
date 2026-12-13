/**
 * typed keys while this package compiles: a `t('...')` missing from the Thai catalog fails typecheck. A `.d.ts`
 * is not emitted to dist, so the apps keep their own declaration (both would clash).
 */
import 'i18next';
import type { agentPagesResources } from './i18n.js';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'history';
    resources: (typeof agentPagesResources)['th'];
  }
}
