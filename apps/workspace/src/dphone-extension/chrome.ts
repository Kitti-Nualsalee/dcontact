import type { ExtensionMessage } from '../dphone/extension-protocol.js';
import type { StorageArea } from './session.js';

type ChromeListener<Args extends unknown[]> = {
  addListener(listener: (...args: Args) => void): void;
  removeListener(listener: (...args: Args) => void): void;
};

type PhoneTab = { id?: number; windowId: number };

export type PhonePort = {
  name: string;
  sender?: { origin?: string; url?: string; id?: string; frameId?: number; tab?: PhoneTab };
  postMessage(message: ExtensionMessage): void;
  disconnect(): void;
  onMessage: ChromeListener<[unknown]>;
  onDisconnect: ChromeListener<[]>;
};

export const browser = (
  globalThis as unknown as {
    chrome: {
      runtime: {
        getURL(path: string): string;
        getContexts(filter: {
          contextTypes: ['TAB'];
          documentUrls: string[];
        }): Promise<{ tabId: number; windowId: number }[]>;
        onConnectExternal: ChromeListener<[PhonePort]>;
      };
      /** this and storage only with their permissions, that is in a build for a Device Hub */
      identity: {
        getRedirectURL(): string;
        launchWebAuthFlow(details: {
          url: string;
          interactive: boolean;
        }): Promise<string | undefined>;
      };
      storage: { session: StorageArea; local: StorageArea };
      action: { onClicked: ChromeListener<[]> };
      tabs: {
        create(properties: { url: string }): Promise<PhoneTab>;
        getCurrent(): Promise<PhoneTab | undefined>;
        update(
          id: number,
          properties: { active: true } | { autoDiscardable: boolean },
        ): Promise<PhoneTab | undefined>;
      };
      windows: { update(id: number, properties: { focused: true }): Promise<unknown> };
    };
  }
).chrome;
