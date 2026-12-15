/** #1248: client of `/api/v1/voice-prompts`. Errors are a closed code, like the rest of the Flow API. */
import type { FlowLanguage } from '@d-contact/flow-engine';

export interface VoicePrompt {
  id: string;
  name: string;
  language: FlowLanguage;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  /** flows whose published version plays this file */
  usedBy: { id: string; name: string }[];
}

export interface VoicePromptList {
  canEdit: boolean;
  limits: { files: number; maxSeconds: number };
  prompts: VoicePrompt[];
}

export interface VoicePromptApi {
  list(): Promise<VoicePromptList>;
  upload(input: { name: string; language: FlowLanguage; wav: Blob }): Promise<VoicePrompt>;
  content(id: string): Promise<Blob>;
  rename(id: string, body: { name: string; expectedUpdatedAt: string }): Promise<VoicePrompt>;
  remove(id: string): Promise<{ id: string }>;
}

/** `send` adds the base URL and the token, and throws a FlowApiError for a refused request. */
export function createVoicePromptApi(
  send: (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Blob | object,
  ) => Promise<Response>,
): VoicePromptApi {
  const at = (id: string) => `/voice-prompts/${encodeURIComponent(id)}`;
  const json = async <T>(response: Promise<Response>) => (await (await response).json()) as T;
  return {
    list: () => json(send('GET', '/voice-prompts')),
    upload: ({ name, language, wav }) =>
      json(send('POST', `/voice-prompts?${new URLSearchParams({ name, language })}`, wav)),
    content: async (id) => (await send('GET', `${at(id)}/content`)).blob(),
    rename: (id, body) => json(send('PATCH', at(id), body)),
    remove: (id) => json(send('DELETE', at(id))),
  };
}
