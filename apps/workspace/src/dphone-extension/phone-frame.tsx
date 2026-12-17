import { useEffect, type ReactNode } from 'react';
import { Button } from '@d-contact/ui-react';
import { catalog, rememberLanguage, type Language } from './catalog.js';

export function PhoneIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 13v-1a9 9 0 0 1 18 0v1M3 13a2 2 0 0 1 2-2h1a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2v-3Zm18 0a2 2 0 0 0-2-2h-1a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h1a2 2 0 0 0 2-2v-3Zm-2 5a4 4 0 0 1-4 4h-3" />
    </svg>
  );
}

/** the page around the phone: brand, language and the reminder to keep the tab open */
export function PhoneFrame(props: {
  language: Language;
  onLanguage(language: Language): void;
  subtitle: string;
  children: ReactNode;
}) {
  const { language, onLanguage, subtitle, children } = props;
  const text = catalog[language];
  useEffect(() => {
    document.documentElement.lang = language;
    rememberLanguage(language);
  }, [language]);
  return (
    <main className="dp-shell">
      <header className="dp-topbar">
        <div className="dp-brand">
          <img src="./d-contact-icon-64.png" width="40" height="40" alt="" />
          <div>
            <h1>{text.brand}</h1>
            <p>{subtitle}</p>
          </div>
        </div>
        <div className="dp-languages" role="group" aria-label={text.languages.label}>
          <Button
            size="sm"
            variant={language === 'th' ? 'secondary' : 'ghost'}
            aria-pressed={language === 'th'}
            onPress={() => onLanguage('th')}
          >
            <span lang="th">{text.languages.th}</span>
          </Button>
          <Button
            size="sm"
            variant={language === 'en' ? 'secondary' : 'ghost'}
            aria-pressed={language === 'en'}
            onPress={() => onLanguage('en')}
          >
            <span lang="en">{text.languages.en}</span>
          </Button>
        </div>
      </header>
      {children}
      <footer className="dp-footer">{text.keepOpen}</footer>
    </main>
  );
}
