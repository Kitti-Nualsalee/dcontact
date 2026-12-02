import { StrictMode, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { createI18n } from '@d-contact/i18n';
import '@d-contact/ui/tokens.css';
import { DEFAULT_LOCALE, NAMESPACE, resources, type Locale } from '../shared/i18n';
import type { BootInfo } from '../shared/bridge';
import { App } from './app';
import './app.css';

const boot = await window.dphone.boot();
const i18n = createI18n({
  resources,
  locale: boot.settings.locale ?? DEFAULT_LOCALE,
  defaultNamespace: NAMESPACE,
});
document.documentElement.lang = i18n.language;

function Root(props: { boot: BootInfo }) {
  const onLocale = useCallback((locale: Locale) => {
    void i18n.changeLanguage(locale);
    document.documentElement.lang = locale;
  }, []);
  return (
    <I18nextProvider i18n={i18n}>
      <App boot={props.boot} onLocale={onLocale} />
    </I18nextProvider>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('root element is missing');
createRoot(root).render(
  <StrictMode>
    <Root boot={boot} />
  </StrictMode>,
);
