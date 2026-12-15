/**
 * #1248: turns the audio file a person picked into the form a phone call plays: 8 kHz mono 16-bit WAV.
 * The browser decodes it (MP3, M4A, WAV…), so the server never runs an audio decoder on an upload, and
 * the person hears the phone-quality result before saving it.
 */
export const PROMPT_SAMPLE_RATE = 8_000;
/** a picked file larger than this is refused before it is decoded */
export const PROMPT_SOURCE_BYTES = 20 * 1024 * 1024;
const MIN_SECONDS = 0.2;

export type PromptProblem = 'TOO_LARGE' | 'UNREADABLE' | 'TOO_SHORT' | 'TOO_LONG';
export type ConvertedPrompt =
  { ok: true; wav: Blob; durationMs: number } | { ok: false; problem: PromptProblem };

/** Mixes the channels to one and writes a WAV file. */
export function encodePromptWav(channels: readonly Float32Array[]): Uint8Array<ArrayBuffer> {
  const length = channels[0]?.length ?? 0;
  const bytes = new Uint8Array(44 + length * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) bytes[offset + i] = value.charCodeAt(i);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, PROMPT_SAMPLE_RATE, true);
  view.setUint32(28, PROMPT_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (const channel of channels) sum += channel[i]!;
    const sample = Math.max(-1, Math.min(1, sum / channels.length));
    view.setInt16(44 + i * 2, Math.round(sample * 32_767), true);
  }
  return bytes;
}

export async function convertPrompt(file: Blob, maxSeconds: number): Promise<ConvertedPrompt> {
  if (file.size > PROMPT_SOURCE_BYTES) return { ok: false, problem: 'TOO_LARGE' };
  let audio: AudioBuffer;
  try {
    // decodeAudioData resamples to the rate of its context
    const context = new OfflineAudioContext(1, 1, PROMPT_SAMPLE_RATE);
    audio = await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    return { ok: false, problem: 'UNREADABLE' };
  }
  if (audio.duration < MIN_SECONDS) return { ok: false, problem: 'TOO_SHORT' };
  if (audio.duration > maxSeconds) return { ok: false, problem: 'TOO_LONG' };
  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) =>
    audio.getChannelData(index),
  );
  return {
    ok: true,
    wav: new Blob([encodePromptWav(channels)], { type: 'audio/wav' }),
    durationMs: Math.round(audio.duration * 1000),
  };
}

/** `1:05` */
export function promptDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The name offered for a picked file: its own name without the extension. */
export function promptNameOf(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_\s]+/g, ' ')
    .trim()
    .slice(0, 80);
}
