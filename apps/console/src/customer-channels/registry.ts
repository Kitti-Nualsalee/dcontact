/**
 * #1095: the channel types the Customer channels pages know
 *
 * a new type is one definition here plus its detail page: the list and the type picker read this array and need no change.
 * "Enabled" is decided by the server: a type whose list answers 404 is off in this deployment and is not shown.
 */
import { createElement, type ComponentType } from 'react';
import { createLineApi, type LineApi } from '../line-channel/api.js';
import { LineSettingsPage } from '../line-channel/line-settings.js';
import { createWebchatApi, type WebchatApi } from '../webchat/api.js';
import { WebchatSettingsPage } from '../webchat/webchat-settings.js';
import { ChannelApiError, type ChannelHttpOptions } from './http.js';
import type { ChannelIdentity } from './channel-icon.js';

export type ChannelTypeSlug = 'webchat' | 'line'; // later: 'facebook' | 'whatsapp' | 'email'

export interface ChannelSummary {
  id: string;
  type: ChannelTypeSlug;
  displayName: string;
  hasIcon: boolean;
  iconUpdatedAt: string | null;
  enabled: boolean;
  queueName: string | null;
  /** short text for the "connected to" column; the key is in the `customerChannels` namespace */
  target: { key: string; values?: { first?: string; more?: number; name?: string } };
  revision: number;
}

export interface ChannelDetailProps {
  /** null opens the create form */
  id: string | null;
  onSaved(id: string): void;
  onBack(): void;
  /** the create form was opened by someone who cannot add channels: leave it without a history entry */
  onNotAllowed(): void;
}

export interface ChannelTypeDefinition {
  slug: ChannelTypeSlug;
  /** value of the `ChannelType` enum */
  channelType: 'WEBCHAT' | 'LINE';
  /** keys below are in the `customerChannels` namespace */
  labelKey: string;
  descriptionKey: string;
  /** the letter on the default icon tile */
  markKey: string;
  /** `--dc-channel-<token>-bg` / `-fg` */
  identityToken: ChannelIdentity;
  /** null = the feature is off in this deployment (the API answered 404) */
  list(): Promise<{ canEdit: boolean; channels: ChannelSummary[] } | null>;
  icon(id: string, version: string | null): Promise<Blob | null>;
  Detail: ComponentType<ChannelDetailProps>;
}

export interface ChannelTypesContext extends ChannelHttpOptions {
  /** base URL as visitors' browsers and LINE must reach the API (shown in the embed code and webhook URL) */
  apiBaseUrl: string;
  onSignIn?: () => void;
}

const offWhenMissing = async <T>(read: () => Promise<T>): Promise<T | null> => {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ChannelApiError && error.status === 404) return null;
    throw error;
  }
};

function webchatType(context: ChannelTypesContext): ChannelTypeDefinition {
  const api: WebchatApi = createWebchatApi(context);
  return {
    slug: 'webchat',
    channelType: 'WEBCHAT',
    labelKey: 'types.webchat.label',
    descriptionKey: 'types.webchat.description',
    markKey: 'types.webchat.mark',
    identityToken: 'webchat',
    async list() {
      const list = await offWhenMissing(() => api.list());
      if (!list) return null;
      return {
        canEdit: list.canEdit,
        channels: list.widgets.map((widget) => ({
          id: widget.id,
          type: 'webchat' as const,
          displayName: widget.displayName,
          hasIcon: widget.hasIcon,
          iconUpdatedAt: widget.iconUpdatedAt,
          enabled: widget.enabled,
          queueName: widget.queueName ?? null,
          revision: widget.revision,
          target: widget.allowedOrigins.length
            ? widget.allowedOrigins.length === 1
              ? { key: 'target.origin', values: { first: widget.allowedOrigins[0]! } }
              : {
                  key: 'target.origins',
                  values: {
                    first: widget.allowedOrigins[0]!,
                    more: widget.allowedOrigins.length - 1,
                  },
                }
            : { key: 'target.noOrigin' },
        })),
      };
    },
    icon: (id, version) => api.icon(id, version),
    Detail: ({ id, onSaved, onBack, onNotAllowed }) =>
      createElement(WebchatSettingsPage, {
        api,
        apiBaseUrl: context.apiBaseUrl,
        id,
        onSaved,
        onBack,
        onNotAllowed,
        ...(context.onSignIn ? { onSignIn: context.onSignIn } : {}),
      }),
  };
}

function lineType(context: ChannelTypesContext): ChannelTypeDefinition {
  const api: LineApi = createLineApi(context);
  return {
    slug: 'line',
    channelType: 'LINE',
    labelKey: 'types.line.label',
    descriptionKey: 'types.line.description',
    markKey: 'types.line.mark',
    identityToken: 'line',
    async list() {
      const list = await offWhenMissing(() => api.list());
      if (!list) return null;
      return {
        canEdit: list.canEdit,
        channels: list.channels.map((channel) => ({
          id: channel.id,
          type: 'line' as const,
          displayName: channel.displayName,
          hasIcon: channel.hasIcon,
          iconUpdatedAt: channel.iconUpdatedAt,
          enabled: channel.enabled,
          queueName: channel.queueName ?? null,
          revision: channel.revision,
          target: channel.botName
            ? { key: 'target.bot', values: { name: channel.botName } }
            : { key: 'target.notConnected' },
        })),
      };
    },
    icon: (id, version) => api.icon(id, version),
    Detail: ({ id, onSaved, onBack, onNotAllowed }) =>
      createElement(LineSettingsPage, {
        api,
        apiBaseUrl: context.apiBaseUrl,
        id,
        onSaved,
        onBack,
        onNotAllowed,
        ...(context.onSignIn ? { onSignIn: context.onSignIn } : {}),
      }),
  };
}

/** the order here is the order of the list and of the picker */
export function createChannelTypes(context: ChannelTypesContext): readonly ChannelTypeDefinition[] {
  return [webchatType(context), lineType(context)];
}
