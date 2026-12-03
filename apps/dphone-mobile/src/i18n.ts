import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import mobileEn from './locales/en/mobile.json';
import mobileTh from './locales/th/mobile.json';

export const resources = {
  th: { mobile: mobileTh },
  en: { mobile: mobileEn },
} as const;
export type Locale = keyof typeof resources;

/** Thai first, like the other D-Contact apps; the Agent can switch in the app */
export const i18n = i18next.createInstance();
void i18n.use(initReactI18next).init({
  resources,
  lng: 'th',
  fallbackLng: 'th',
  ns: ['mobile'],
  defaultNS: 'mobile',
  interpolation: { escapeValue: false },
  initAsync: false,
  returnNull: false,
});

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'mobile';
    resources: (typeof resources)['th'];
  }
}
