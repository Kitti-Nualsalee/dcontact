/**
 * #1248: the prompt files a voice flow can use, loaded once per editor. The settings, the canvas and the
 * try-out panel read names and play files from here. A chat flow never loads it.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { toastQueue } from '@d-contact/ui-react';
import { usePlayer, type PromptPlayer } from './prompt-player.js';
import type { VoicePrompt, VoicePromptApi } from './prompts-api.js';

export interface PromptLibrary {
  status: 'off' | 'loading' | 'error' | 'ready';
  prompts: readonly VoicePrompt[];
  find(id: string): VoicePrompt | undefined;
  /** the name of a file for the screen, also when it is not in the list */
  name(id: string): string;
  retry(): void;
  player: Pick<PromptPlayer, 'active' | 'stop'> & {
    /** plays the files in order; `key` names what is playing */
    play(key: string, ids: readonly string[]): void;
  };
}

const off: PromptLibrary = {
  status: 'off',
  prompts: [],
  find: () => undefined,
  name: () => '',
  retry: () => undefined,
  player: { active: null, stop: () => undefined, play: () => undefined },
};

const Context = createContext<PromptLibrary>(off);

export const usePromptLibrary = () => useContext(Context);

export function PromptLibraryProvider({
  api,
  enabled,
  children,
}: {
  api: VoicePromptApi;
  enabled: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation('flows');
  const [state, setState] = useState<Pick<PromptLibrary, 'status' | 'prompts'>>({
    status: enabled ? 'loading' : 'off',
    prompts: [],
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return setState({ status: 'off', prompts: [] });
    let live = true;
    setState({ status: 'loading', prompts: [] });
    api.list().then(
      ({ prompts }) => live && setState({ status: 'ready', prompts }),
      () => live && setState({ status: 'error', prompts: [] }),
    );
    return () => {
      live = false;
    };
  }, [api, enabled, attempt]);
  const player = usePlayer(() =>
    toastQueue.add({ title: t('prompts.playFailed'), tone: 'critical' }, { timeout: 6000 }),
  );
  const { active, play, stop } = player;
  const playIds = useCallback(
    (key: string, ids: readonly string[]) =>
      void play(
        key,
        ids.map((id) => () => api.content(id)),
      ),
    [api, play],
  );
  const value = useMemo<PromptLibrary>(() => {
    const byId = new Map(state.prompts.map((prompt) => [prompt.id.toLowerCase(), prompt]));
    const find = (id: string) => byId.get(id.toLowerCase());
    return {
      ...state,
      find,
      name: (id) =>
        find(id)?.name ?? t(state.status === 'ready' ? 'voice.missingFile' : 'voice.unnamedFile'),
      retry: () => setAttempt((n) => n + 1),
      player: { active, stop, play: playIds },
    };
  }, [state, active, stop, playIds, t]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
