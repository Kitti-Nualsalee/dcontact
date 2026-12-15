/** #1248: in-memory voice prompts for the review harness (`?view=flows&section=prompts`). */
import { FlowApiError } from './api.js';
import { encodePromptWav } from './prompt-audio.js';
import type { VoicePrompt, VoicePromptApi } from './prompts-api.js';

const idOf = (n: number) => `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`;
/** the files the sample voice flow plays */
export const PROMPT_GREETING_TH = idOf(1);
export const PROMPT_GREETING_EN = idOf(2);
export const PROMPT_MENU_TH = idOf(3);

export function createFakePromptApi(canEdit: boolean): VoicePromptApi {
  const at = '2026-12-13T09:00:00.000Z';
  const tone = (seconds: number) =>
    new Blob(
      [
        encodePromptWav([
          Float32Array.from(
            { length: seconds * 8_000 },
            (_, i) => Math.sin((i / 8_000) * 2 * Math.PI * 440) * 0.2,
          ),
        ]),
      ],
      { type: 'audio/wav' },
    );
  const files = new Map<string, Blob>();
  let next = 1;
  const add = (
    prompt: Pick<VoicePrompt, 'name' | 'language'> & Partial<VoicePrompt>,
    wav: Blob,
  ) => {
    const id = idOf(next++);
    files.set(id, wav);
    return {
      id,
      durationMs: ((wav.size - 44) / 16_000) * 1000,
      sizeBytes: wav.size,
      createdAt: at,
      updatedAt: at,
      usedBy: [],
      ...prompt,
    } satisfies VoicePrompt;
  };
  let prompts: VoicePrompt[] = [
    add(
      {
        name: 'คำทักทายสายหลัก', // allow-thai: sample prompt name in the review harness
        language: 'th',
        usedBy: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Main line' }],
      },
      tone(3),
    ),
    add({ name: 'Main line greeting', language: 'en' }, tone(2)),
    add(
      {
        name: 'เมนูหลัก กด 1 สอบถามยอดและใบแจ้งหนี้ กด 2 แจ้งปัญหาการใช้งาน กด 0 คุยกับ Agent', // allow-thai: a long sample name, to check wrapping
        language: 'th',
      },
      tone(12),
    ),
  ];
  const fail = (status: number, code: string, field?: string): never => {
    throw new FlowApiError(status, code, field);
  };
  const run = <T>(work: () => T) =>
    new Promise<T>((resolve, reject) => {
      setTimeout(() => {
        try {
          resolve(work());
        } catch (error) {
          reject(error as Error);
        }
      }, 120);
    });
  const named = (name: string, language: string, except?: string) =>
    prompts.some(
      (prompt) =>
        prompt.id !== except &&
        prompt.language === language &&
        prompt.name.toLowerCase() === name.toLowerCase(),
    );
  const find = (id: string): VoicePrompt =>
    prompts.find((prompt) => prompt.id === id) ?? fail(404, 'NOT_FOUND');
  return {
    list: () =>
      run(() => ({ canEdit, limits: { files: 200, maxSeconds: 180 }, prompts: [...prompts] })),
    upload: ({ name, language, wav }) =>
      run(() => {
        if (named(name, language)) fail(409, 'NAME_TAKEN', 'name');
        const prompt = add({ name, language }, wav);
        prompts = [...prompts, prompt];
        return prompt;
      }),
    content: (id) => run(() => files.get(id) ?? fail(404, 'NOT_FOUND')),
    rename: (id, body) =>
      run(() => {
        const prompt = find(id);
        if (named(body.name, prompt.language, id)) fail(409, 'NAME_TAKEN', 'name');
        const renamed = { ...prompt, name: body.name };
        prompts = prompts.map((item) => (item.id === id ? renamed : item));
        return renamed;
      }),
    remove: (id) =>
      run(() => {
        if (find(id).usedBy.length) fail(409, 'IN_USE');
        prompts = prompts.filter((prompt) => prompt.id !== id);
        return { id };
      }),
  };
}
