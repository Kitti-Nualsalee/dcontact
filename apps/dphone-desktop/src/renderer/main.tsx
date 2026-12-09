import { StrictMode, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { createI18n } from '@d-contact/i18n';
import '@d-contact/ui/tokens.css';
import { DEFAULT_LOCALE, NAMESPACE, resources } from '../shared/i18n';
import type { AppSettings, BootInfo } from '../shared/bridge';
import { App } from './app';
import './theme/theme.css';
import './app.css';

const boot = await window.dphone.boot();
const i18n = createI18n({
  resources,
  locale: boot.settings.locale ?? DEFAULT_LOCALE,
  defaultNamespace: NAMESPACE,
});
document.documentElement.lang = i18n.language;
document.documentElement.dataset.theme = boot.settings.theme;

function Root(props: { boot: BootInfo }) {
  const onSettings = useCallback(({ locale, theme }: AppSettings) => {
    void i18n.changeLanguage(locale);
    document.documentElement.lang = locale;
    document.documentElement.dataset.theme = theme;
  }, []);
  return (
    <I18nextProvider i18n={i18n}>
      <App boot={props.boot} onSettings={onSettings} />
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
