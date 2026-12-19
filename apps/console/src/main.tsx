import { CustomerOverviewPage } from './customer-overview/customer-overview-page.js';
import { createCustomerOverviewApi } from './customer-overview/api.js';
import { VoiceRoutingPage } from './voice-routing/voice-routing-page.js';
import { TenantPeoplePage } from './tenant-people/tenant-people.js';
import { createPeopleApi } from './tenant-people/api.js';
import { CustomersPage } from './customers/customers-page.js';
import { createCustomersApi } from './customers/api.js';
import { CustomerTagsPage } from './customer-tags/customer-tags-page.js';
import { createCustomerTagsApi } from './customer-tags/api.js';
import { CustomerImportPage } from './customer-import/customer-import-page.js';
import { createCustomerImportApi } from './customer-import/api.js';
import { createCatalogApi } from './voice-routing/api.js';
import { StrictMode, useEffect, useMemo, useState } from 'react';
import { AuthProvider } from 'react-oidc-context';
import { User, UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { createRoot } from 'react-dom/client';
import {
  CasesSurface,
  ConsoleAuthRoot,
  HistorySurface,
  OutboundSurface,
  QUALITY_APPS,
  QualitySurface,
  WFM_APPS,
  WfmSurface,
  type WfmApp,
  RecordingsSurface,
  TeamHistorySurface,
  type QualityApp,
} from './auth-root.js';
import { ConsoleApp } from './console-app.js';
import { createConsoleApi } from './console-api.js';
import { GovernancePage } from './governance-page.js';
import { createGovernanceApi } from './governance-api.js';
import { createCg5ConsoleApi } from './cg5-console-api.js';
import { parseGovernanceLocation, type GovernanceViewer } from './governance-model.js';
import { PreferenceCenter } from './preference-center.js';
import { createJourneyAuthoringApi } from './journey-authoring/api.js';
import { LazyFlowsHarness } from './flows/lazy.js';
import { createUatApi } from './journey-authoring/uat-api.js';
import { resolveConsoleView } from './auth-session.js';
import { JourneyAuthoringConsole } from './journey-authoring/journey-authoring.js';
import { SessionLocaleProvider } from '@d-contact/i18n/react';
import { claimCrossAppWindow, shellUserFromClaims } from '@d-contact/ui-react';
import { appI18n } from './i18n/index.js';
import { LocaleProbe } from './i18n/locale-probe.js';
import { ConsoleHome } from './home/home.js';
import { ConsoleShell } from './shell/console-shell.js';
import { createBusinessHoursApi } from './business-hours/api.js';
import { BusinessHoursPage } from './business-hours/business-hours.js';
import { createDispositionsApi } from './dispositions/api.js';
import { DispositionsPage } from './dispositions/dispositions.js';
import { createConfigHistoryApi } from './config-history/api.js';
import { ConfigHistoryPage } from './config-history/config-history-page.js';
import { createInboundBlocksApi } from './inbound-blocks/api.js';
import { InboundBlocksPage } from './inbound-blocks/inbound-blocks-page.js';
import { createCrmUrlApi } from './crm-url/api.js';
import { CrmUrlPage } from './crm-url/crm-url-page.js';
import { createRolesApi } from './roles/api.js';
import { RolesPage } from './roles/roles-page.js';
import { createEmbedOriginApi } from './dphone-embedding/api.js';
import { DphoneEmbedding } from './dphone-embedding/dphone-embedding.js';
import { createChatSettingsApi } from './customer-channels/api.js';
import { CustomerChannelsPage } from './customer-channels/customer-channels-page.js';
import { createChannelTypes } from './customer-channels/registry.js';
import { createTeamScopeApi } from './team-scopes/api.js';
import { createLineInboundApi } from './line-inbound/api.js';
import { LineInbound } from './line-inbound/line-inbound.js';
import { createAccountApi, createAccountPolicyApi } from './account/api.js';
import { AccountPage, AccountPolicyPage } from './account/account.js';
import { stashVerifyToken } from './account/model.js';
import './style.css';

// AC5 (#598): email verification link — move the token out of the URL/history before render and before the login redirect
if (new URL(window.location.href).searchParams.get('view') === 'account') {
  stashVerifyToken(new URL(window.location.href), window.sessionStorage, window.history);
}

// #1158 (ADR-041): Workspace links reuse this window by name instead of a new tab each time
claimCrossAppWindow('console');

const root = document.getElementById('root');
if (!root) throw new Error('root element is required');
createRoot(root).render(
  <StrictMode>
    {import.meta.env.MODE === 'e2e' ? (
      <SessionLocaleProvider i18n={appI18n}>
        <ConsoleE2eRoot />
      </SessionLocaleProvider>
    ) : (
      <ConsoleAuthRoot />
    )}
  </StrictMode>,
);

// #588: simulated user for the user menu — sign-outs are counted in `window.__signOuts` for the spec to check
function e2eShellUser(tenantAlias: string | undefined) {
  return {
    account: {
      user: shellUserFromClaims(
        {
          name: 'Console Tester',
          email: 'console-e2e@demo.example',
          realm_access: { roles: ['admin', 'offline_access'] },
        },
        tenantAlias,
      ),
      // `?signout=fail` simulates a failed sign-out redirect
      onSignOut: async () => {
        const w = window as unknown as { __signOuts?: number };
        w.__signOuts = (w.__signOuts ?? 0) + 1;
        if (new URL(window.location.href).searchParams.get('signout') === 'fail') {
          throw new Error('signout failed');
        }
      },
    },
  };
}

// e2e harness controls are not product UI, so they stay out of the catalog
const HARNESS_SWITCH_IDENTITY = 'Switch identity fixture';
const HARNESS_MISSING_CONTEXT = 'missing context';

function HistoryE2eRoot({
  surface = 'history',
}: {
  surface?:
    'history' | 'cases' | 'recordings' | 'team-history' | 'outbound-preview' | QualityApp | WfmApp;
}) {
  const url = new URL(window.location.href);
  const [identity, setIdentity] = useState('first');
  const manager = useMemo(
    () =>
      new UserManager({
        authority: 'https://synthetic-idp.example',
        client_id: 'history-e2e',
        redirect_uri: window.location.origin,
        automaticSilentRenew: false,
        monitorSession: false,
        userStore: new WebStorageStateStore({ store: window.sessionStorage }),
      }),
    [],
  );
  useEffect(() => {
    // #1075: `e2e-roles=supervisor` gives the synthetic token realm roles, so a page that picks a view by role can be tested
    const roles = url.searchParams.get('e2e-roles');
    const user = new User({
      access_token: roles
        ? `e30.${btoa(JSON.stringify({ realm_access: { roles: roles.split(',') } }))}.e2e-${identity}`
        : `e2e-${identity}`,
      token_type: 'Bearer',
      profile: {
        iss: 'https://synthetic-idp.example',
        aud: 'history-e2e',
        sub: identity,
        exp: 2000000000,
        iat: 1700000000,
        tenant_slug: url.searchParams.get('tenant') ?? 'demo',
        tenant_id: 'synthetic-tenant',
        dc_user_id: identity,
      },
    });
    void manager.storeUser(user).then(() => manager.events.load(user));
  }, [manager, identity]);
  return (
    <>
      {url.searchParams.has('identityHarness') ? (
        <button onClick={() => setIdentity('second')}>{HARNESS_SWITCH_IDENTITY}</button>
      ) : null}
      <AuthProvider userManager={manager} skipSigninCallback>
        {WFM_APPS.includes(surface as WfmApp) ? (
          <WfmSurface
            app={surface as WfmApp}
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        ) : QUALITY_APPS.includes(surface as QualityApp) ? (
          <QualitySurface
            app={surface as QualityApp}
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        ) : surface === 'outbound-preview' ? (
          <OutboundSurface
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        ) : surface === 'recordings' ? (
          <RecordingsSurface
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        ) : surface === 'team-history' ? (
          <TeamHistorySurface
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        ) : surface === 'cases' ? (
          <CasesSurface
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        ) : (
          <HistorySurface
            apiBaseUrl={window.location.origin}
            tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          />
        )}
      </AuthProvider>
    </>
  );
}

function ChannelsE2eRoot({ tenant }: { tenant: string | null }) {
  const baseUrl =
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
  const { types, chatSettings } = useMemo(() => {
    const options = { baseUrl, accessToken: () => 'e2e-access-token' };
    return {
      types: createChannelTypes({ ...options, apiBaseUrl: baseUrl }),
      chatSettings: createChatSettingsApi(options),
    };
  }, [baseUrl]);
  return (
    <ConsoleShell
      {...e2eShellUser(tenant ?? undefined)}
      apiBaseUrl={baseUrl}
      accessToken={() => 'e2e-access-token'}
      tenantAlias={tenant ?? 'demo'}
      appId="customer-channels"
    >
      <CustomerChannelsPage types={types} chatSettings={chatSettings} />
    </ConsoleShell>
  );
}

function ConsoleE2eRoot() {
  const url = new URL(window.location.href);
  if (url.searchParams.has('authRootHarness')) return <ConsoleAuthRoot />;
  const contextId = url.searchParams.get('context');
  const contactId = url.searchParams.get('contactId');
  const api = createConsoleApi({
    baseUrl: (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
    accessToken: () => 'e2e-access-token',
  });
  // same rule as ConsoleAuthRoot: with no view/context open Home
  const view = resolveConsoleView(
    url,
    import.meta.env.VITE_CONSOLE_DEFAULT_VIEW as string | undefined,
  );
  if (view === 'home')
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={
          (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin
        }
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? undefined}
        appId="home"
      >
        {(navigation) => <ConsoleHome navigation={navigation} />}
      </ConsoleShell>
    );
  if (view === 'i18n') return <LocaleProbe />;
  if (view === 'voice-routing')
    return (
      <VoiceRoutingPage
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createCatalogApi({
          baseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        identityKey="e2e-voice"
      />
    );
  if (view === 'agent-history') return <HistoryE2eRoot />;
  if (view === 'team-cases') return <HistoryE2eRoot surface="cases" />;
  if (view === 'team-recordings') return <HistoryE2eRoot surface="recordings" />;
  if (view === 'team-history') return <HistoryE2eRoot surface="team-history" />;
  const qualityApp = QUALITY_APPS.find((app) => app === view);
  if (qualityApp) return <HistoryE2eRoot surface={qualityApp} />;
  const wfmApp = WFM_APPS.find((app) => app === view);
  if (wfmApp) return <HistoryE2eRoot surface={wfmApp} />;
  if (view === 'outbound-preview') return <HistoryE2eRoot surface="outbound-preview" />;
  if (view === 'tenant-people')
    return (
      <TenantPeoplePage
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createPeopleApi({
          baseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        identityKey="e2e-people"
      />
    );
  if (view === 'customers')
    // Cus360 C2 (#792): browser-test harness — the simulated token is mapped to an actor at the sandbox proxy
    return (
      <CustomersPage
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createCustomersApi({
          baseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        identityKey="e2e-customers"
      />
    );
  if (view === 'customer-overview' || view === 'customer-rules')
    return (
      <CustomerOverviewPage
        mode={view === 'customer-rules' ? 'rules' : 'overview'}
        signedIn={true}
        onSignIn={() => undefined}
        identityKey="e2e-overview"
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createCustomerOverviewApi({
          baseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
      />
    );
  if (view === 'customer-tags')
    return (
      <CustomerTagsPage
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createCustomerTagsApi({
          baseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        identityKey="e2e-customer-tags"
      />
    );
  if (view === 'customer-import')
    return (
      <CustomerImportPage
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createCustomerImportApi({
          baseUrl: window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        identityKey="e2e-customer-import"
      />
    );
  if (view === 'business-hours') {
    // #1214: browser-test harness — the test (or a local mock) answers `/api/v1/business-hours` itself
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="business-hours"
      >
        <BusinessHoursPage
          api={createBusinessHoursApi({ baseUrl, accessToken: () => 'e2e-access-token' })}
        />
      </ConsoleShell>
    );
  }
  if (view === 'dispositions') {
    // AM3: browser-test harness — the test (or a local mock) answers `/api/v1/dispositions` itself
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="dispositions"
      >
        <DispositionsPage
          api={createDispositionsApi({ baseUrl, accessToken: () => 'e2e-access-token' })}
        />
      </ConsoleShell>
    );
  }
  if (view === 'config-history') {
    // #1321: browser-test harness — the test answers `/api/v1/config-history` itself
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="config-history"
      >
        <ConfigHistoryPage
          api={createConfigHistoryApi({ baseUrl, accessToken: () => 'e2e-access-token' })}
        />
      </ConsoleShell>
    );
  }
  if (view === 'inbound-blocks') {
    // #1327: browser-test harness — the test answers `/api/v1/inbound-blocks` itself
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="inbound-blocks"
      >
        <InboundBlocksPage
          api={createInboundBlocksApi({ baseUrl, accessToken: () => 'e2e-access-token' })}
        />
      </ConsoleShell>
    );
  }
  if (view === 'crm-url') {
    // #1340: browser-test harness — the test answers `/api/v1/tenant/crm-url` itself
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="crm-url"
      >
        <CrmUrlPage api={createCrmUrlApi({ baseUrl, accessToken: () => 'e2e-access-token' })} />
      </ConsoleShell>
    );
  }
  if (view === 'roles') {
    // #1323: browser-test harness — the test answers `/api/v1/tenant/roles` itself
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="roles"
      >
        <RolesPage api={createRolesApi({ baseUrl, accessToken: () => 'e2e-access-token' })} />
      </ConsoleShell>
    );
  }
  if (view === 'dphone-embedding') {
    // the viewer from the query is usable only in the e2e harness; production reads the role from the token
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={
          (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin
        }
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId="dphone-embedding"
      >
        <DphoneEmbedding
          api={createEmbedOriginApi({
            baseUrl:
              (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
            accessToken: () => 'e2e-access-token',
          })}
          canEdit={url.searchParams.get('viewer') !== 'SUPERVISOR'}
          tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
          embedBaseUrl="https://api.dcontact.test"
          dev={false}
          teamScopes={createTeamScopeApi({
            baseUrl:
              (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
            accessToken: () => 'e2e-access-token',
          })}
        />
      </ConsoleShell>
    );
  }
  if (view === 'customer-channels')
    return <ChannelsE2eRoot tenant={url.searchParams.get('tenant')} />;
  if (view === 'account' || view === 'account-policy') {
    const baseUrl =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin;
    // the role from the query is usable only in the e2e harness; production reads the role from the token
    const admin = url.searchParams.get('viewer') !== 'AGENT';
    const shell = e2eShellUser(url.searchParams.get('tenant') ?? undefined);
    if (!admin) shell.account.user = { ...shell.account.user, roles: ['agent'] };
    return (
      <ConsoleShell
        {...shell}
        apiBaseUrl={baseUrl}
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? 'demo'}
        appId={view}
      >
        {view === 'account' ? (
          <AccountPage
            api={createAccountApi({ baseUrl, accessToken: () => 'e2e-access-token' })}
            verifyStorage={window.sessionStorage}
          />
        ) : (
          <AccountPolicyPage
            api={createAccountPolicyApi({ baseUrl, accessToken: () => 'e2e-access-token' })}
            canEdit={admin}
          />
        )}
      </ConsoleShell>
    );
  }
  if (view === 'line-inbound') {
    // #566/#567: the pilot's LINE inbound page — the e2e harness uses a mock API at VITE_API_BASE_URL
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={
          (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin
        }
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? undefined}
        appId="journeys"
      >
        <LineInbound
          api={createLineInboundApi({
            baseUrl:
              (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
            accessToken: () => 'e2e-access-token',
          })}
        />
      </ConsoleShell>
    );
  }
  if (view === 'flows') {
    // #1201: the Flow Designer on an in-memory API — `viewer=SUPERVISOR` shows the read-only screens
    return (
      <LazyFlowsHarness
        canEdit={url.searchParams.get('viewer') !== 'SUPERVISOR'}
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl:
            (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
      />
    );
  }
  if (view === 'journeys') {
    return (
      <ConsoleShell
        {...e2eShellUser(url.searchParams.get('tenant') ?? undefined)}
        apiBaseUrl={
          (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin
        }
        accessToken={() => 'e2e-access-token'}
        tenantAlias={url.searchParams.get('tenant') ?? undefined}
        appId="journeys"
      >
        <JourneyAuthoringConsole
          api={createJourneyAuthoringApi({
            baseUrl:
              (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
            accessToken: () => 'e2e-access-token',
          })}
          uatApi={createUatApi({
            baseUrl:
              (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
            accessToken: () => 'e2e-access-token',
          })}
          scope="e2e"
          initialJourneyId={url.searchParams.get('journey') ?? undefined}
        />
      </ConsoleShell>
    );
  }
  if (view === 'governance') {
    // the viewer from the query is usable only in the e2e harness; production reads the role from the token only
    const requested = url.searchParams.get('viewer');
    const viewer: GovernanceViewer =
      requested === 'SUPERVISOR' || requested === 'TENANT_ADMIN' ? requested : 'COMPLIANCE';
    // #654/#658: wrapped in ConsoleShell like the other pages — flag off / API down = the original page exactly (fail-safe)
    return (
      <GovernancePage
        shell={{
          ...e2eShellUser(url.searchParams.get('tenant') ?? undefined),
          apiBaseUrl:
            (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
          accessToken: () => 'e2e-access-token',
          tenantAlias: url.searchParams.get('tenant') ?? undefined,
        }}
        api={createGovernanceApi({
          baseUrl:
            (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        cg5Api={createCg5ConsoleApi({
          baseUrl:
            (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? window.location.origin,
          accessToken: () => 'e2e-access-token',
        })}
        viewer={viewer}
        initialLocation={parseGovernanceLocation(url)}
      />
    );
  }
  return view === 'preferences' && contactId ? (
    <PreferenceCenter api={api} contactId={contactId} viewer="ADMIN" />
  ) : contextId ? (
    <ConsoleApp api={api} contextId={contextId} />
  ) : (
    <main className="empty">{HARNESS_MISSING_CONTEXT}</main>
  );
}
