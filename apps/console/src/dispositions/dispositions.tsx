/**
 * AM3: Routing › Dispositions — the contact results Agents record, the sets queues offer, and the queue bindings.
 *
 * - an Admin changes; a Supervisor reads (`canEdit` comes from the API, which checks the role again on every request)
 * - nothing is deleted except a set nobody uses: a result is disabled instead, and Agents stop seeing it
 */
import { useRef, useState } from 'react';
import { Button, Tab, TabList, TabPanel, Tabs } from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import type { DispositionsApi } from './api.js';
import { useLoad, useText } from './common.js';
import { DispositionsTab } from './dispositions-tab.js';
import { dispositionsError } from './model.js';
import { QueuesTab } from './queues-tab.js';
import { SetsTab } from './sets-tab.js';
import './dispositions.css';

type TabId = 'items' | 'sets' | 'queues';

export function DispositionsPage({
  api,
  onSignIn,
}: {
  api: DispositionsApi;
  onSignIn?: () => void;
}) {
  const { t, tx } = useText();
  const ready = useShellTokens();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [state, reload] = useLoad(() => api.list(), 'dispositions');
  const [tab, setTab] = useState<TabId>('items');
  const data = state.data;
  /** the button that asked for the queues tab is hidden with its panel, so the focus follows to the tab */
  const openQueues = () => {
    setTab('queues');
    window.requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('[role="tab"][id$="-tab-queues"]')?.focus(),
    );
  };

  if (!ready)
    return (
      <main className="dp-root" aria-busy="true">
        <p className="dp-muted">{t('loading')}</p>
      </main>
    );

  const failure = state.status === 'failed' ? dispositionsError(state.error) : undefined;
  const stale = state.status === 'loading';
  return (
    <main className="dp-root">
      <header className="dp-head">
        <h1 ref={headingRef} tabIndex={-1}>
          {t('title')}
        </h1>
        <p className="dp-muted">{t('intro')}</p>
      </header>

      {failure ? (
        <section role="alert" className="dp-alert">
          <p>{tx(`errors.${failure.key === 'FORBIDDEN' ? 'VIEW_FORBIDDEN' : failure.key}`)}</p>
          {failure.key === 'SIGNED_OUT' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          {failure.key !== 'FORBIDDEN' && failure.key !== 'UNAVAILABLE' ? (
            <Button onPress={reload}>{t('retry')}</Button>
          ) : null}
        </section>
      ) : null}

      {!data && state.status === 'loading' ? <ListSkeleton label={t('loading')} /> : null}

      {data ? (
        <>
          {!data.canEdit ? <p className="dp-note">{t('readOnly')}</p> : null}
          <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key as TabId)}>
            <TabList aria-label={t('tabs.label')}>
              <Tab id="items">{t('tabs.items')}</Tab>
              <Tab id="sets">{t('tabs.sets')}</Tab>
              <Tab id="queues">{t('tabs.queues')}</Tab>
            </TabList>
            {/* every panel stays mounted, so a draft in one tab survives a look at another */}
            <TabPanel id="items" className="dp-panel" shouldForceMount>
              <DispositionsTab
                api={api}
                data={data}
                stale={stale}
                onChanged={reload}
                onOpenQueues={openQueues}
              />
            </TabPanel>
            <TabPanel id="sets" className="dp-panel" shouldForceMount>
              <SetsTab
                api={api}
                data={data}
                stale={stale}
                onChanged={reload}
                onOpenQueues={openQueues}
              />
            </TabPanel>
            <TabPanel id="queues" className="dp-panel" shouldForceMount>
              <QueuesTab api={api} data={data} stale={stale} onChanged={reload} />
            </TabPanel>
          </Tabs>
        </>
      ) : null}
    </main>
  );
}

function ListSkeleton({ label }: { label: string }) {
  return (
    <div className="dp-skeleton" role="status" aria-label={label}>
      <span className="dp-skeleton-tabs" />
      <span className="dp-skeleton-bar" />
      {Array.from({ length: 4 }, (_, index) => (
        <span key={index} className="dp-skeleton-row" />
      ))}
    </div>
  );
}
