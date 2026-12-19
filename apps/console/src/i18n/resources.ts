import coreSettingsTh from './locales/th/core-settings.json' with { type: 'json' };
import coreSettingsEn from './locales/en/core-settings.json' with { type: 'json' };
import voiceRoutingTh from './locales/th/voice-routing.json' with { type: 'json' };
import tenantPeopleTh from './locales/th/tenant-people.json' with { type: 'json' };
import tenantPeopleEn from './locales/en/tenant-people.json' with { type: 'json' };
import voiceRoutingEn from './locales/en/voice-routing.json' with { type: 'json' };
/**
 * D1.11 (#450): the app's message catalogs — both language bundles load at startup (not lazy)
 * so the language can be switched instantly with no request and no reload
 *
 * namespaces by app/screen: `common` is shared across the app; pages moved to the new shell (D1.14/D1.15)
 * add their own namespace, e.g. `journeys` — keys have the shape `<category>.<thing>.<action>`
 * `pnpm i18n:check` in CI fails when a key is missing from either language
 */
// subpath without CSS — resources can be imported in Node unit tests
import { uiResources } from '@d-contact/ui-react/i18n';
// #1184 U4: the history namespace belongs to the pages shared with the Workspace
import { agentPagesResources } from '@d-contact/agent-pages/i18n';
import commonEn from './locales/en/common.json' with { type: 'json' };
import commonTh from './locales/th/common.json' with { type: 'json' };
import journeysEn from './locales/en/journeys.json' with { type: 'json' };
import flowsEn from './locales/en/flows.json' with { type: 'json' };
import flowsTh from './locales/th/flows.json' with { type: 'json' };
import journeysTh from './locales/th/journeys.json' with { type: 'json' };
import integrationsEn from './locales/en/integrations.json' with { type: 'json' };
import integrationsTh from './locales/th/integrations.json' with { type: 'json' };
import governanceEn from './locales/en/governance.json' with { type: 'json' };
import governanceTh from './locales/th/governance.json' with { type: 'json' };
import accountEn from './locales/en/account.json' with { type: 'json' };
import accountTh from './locales/th/account.json' with { type: 'json' };

import homeEn from './locales/en/home.json' with { type: 'json' };
import homeTh from './locales/th/home.json' with { type: 'json' };
import customersEn from './locales/en/customers.json' with { type: 'json' };
import customersTh from './locales/th/customers.json' with { type: 'json' };
import customerTagsEn from './locales/en/customer-tags.json' with { type: 'json' };
import customerTagsTh from './locales/th/customer-tags.json' with { type: 'json' };

import customerOverviewTh from './locales/th/customer-overview.json' with { type: 'json' };
import customerOverviewEn from './locales/en/customer-overview.json' with { type: 'json' };

import customerActivityTh from './locales/th/customer-activity.json' with { type: 'json' };
import customerActivityEn from './locales/en/customer-activity.json' with { type: 'json' };

import customerImportTh from './locales/th/customer-import.json' with { type: 'json' };
import customerImportEn from './locales/en/customer-import.json' with { type: 'json' };

import customerAccessTh from './locales/th/customer-access.json' with { type: 'json' };
import customerAccessEn from './locales/en/customer-access.json' with { type: 'json' };

import webchatTh from './locales/th/webchat.json' with { type: 'json' };
import webchatEn from './locales/en/webchat.json' with { type: 'json' };
import customerChannelsTh from './locales/th/customer-channels.json' with { type: 'json' };
import customerChannelsEn from './locales/en/customer-channels.json' with { type: 'json' };
import lineChannelTh from './locales/th/line-channel.json' with { type: 'json' };
import lineChannelEn from './locales/en/line-channel.json' with { type: 'json' };
import businessHoursTh from './locales/th/business-hours.json' with { type: 'json' };
import businessHoursEn from './locales/en/business-hours.json' with { type: 'json' };

import dispositionsTh from './locales/th/dispositions.json' with { type: 'json' };
import dispositionsEn from './locales/en/dispositions.json' with { type: 'json' };
import rolesTh from './locales/th/roles.json' with { type: 'json' };
import rolesEn from './locales/en/roles.json' with { type: 'json' };
import inboundBlocksTh from './locales/th/inbound-blocks.json' with { type: 'json' };
import inboundBlocksEn from './locales/en/inbound-blocks.json' with { type: 'json' };
import crmUrlTh from './locales/th/crm-url.json' with { type: 'json' };
import crmUrlEn from './locales/en/crm-url.json' with { type: 'json' };
import configHistoryTh from './locales/th/config-history.json' with { type: 'json' };
import configHistoryEn from './locales/en/config-history.json' with { type: 'json' };

export const DEFAULT_NAMESPACE = 'common';

// the component layer's `ui` namespace (ADR-028) loads together, so the language switches across the whole screen at once
export const resources = {
  th: {
    common: commonTh,
    coreSettings: coreSettingsTh,
    voiceRouting: voiceRoutingTh,
    tenantPeople: tenantPeopleTh,
    home: homeTh,
    ...agentPagesResources.th,
    customers: customersTh,
    customerTags: customerTagsTh,
    customerOverview: customerOverviewTh,
    customerActivity: customerActivityTh,
    customerImport: customerImportTh,
    customerAccess: customerAccessTh,
    journeys: journeysTh,
    flows: flowsTh,
    integrations: integrationsTh,
    account: accountTh,
    governance: governanceTh,
    webchat: webchatTh,
    customerChannels: customerChannelsTh,
    lineChannel: lineChannelTh,
    businessHours: businessHoursTh,
    dispositions: dispositionsTh,
    configHistory: configHistoryTh,
    inboundBlocks: inboundBlocksTh,
    crmUrl: crmUrlTh,
    roles: rolesTh,
    ...uiResources.th,
  },
  en: {
    common: commonEn,
    coreSettings: coreSettingsEn,
    voiceRouting: voiceRoutingEn,
    tenantPeople: tenantPeopleEn,
    home: homeEn,
    ...agentPagesResources.en,
    customers: customersEn,
    customerTags: customerTagsEn,
    customerOverview: customerOverviewEn,
    customerActivity: customerActivityEn,
    customerImport: customerImportEn,
    customerAccess: customerAccessEn,
    journeys: journeysEn,
    flows: flowsEn,
    integrations: integrationsEn,
    account: accountEn,
    governance: governanceEn,
    webchat: webchatEn,
    customerChannels: customerChannelsEn,
    lineChannel: lineChannelEn,
    businessHours: businessHoursEn,
    dispositions: dispositionsEn,
    configHistory: configHistoryEn,
    inboundBlocks: inboundBlocksEn,
    crmUrl: crmUrlEn,
    roles: rolesEn,
    ...uiResources.en,
  },
} as const;
