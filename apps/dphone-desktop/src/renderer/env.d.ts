import type { DphoneBridge } from '../shared/bridge';
import type { NAMESPACE, resources } from '../shared/i18n';

declare global {
  interface Window {
    dphone: DphoneBridge;
  }
}

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: typeof NAMESPACE;
    resources: (typeof resources)['th'];
  }
}
