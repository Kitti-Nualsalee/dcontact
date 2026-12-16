/**
 * #1248: checks an uploaded voice prompt and rewrites it in the one form telephony plays.
 *
 * The Console decodes whatever the person picked (MP3, M4A, WAV) in the browser and sends 8 kHz mono
 * 16-bit PCM, the format of a G.711 call, so the server needs no audio decoder. The file is still untrusted:
 * only the samples are kept, under a header written here, and every other chunk is dropped.
 */
export const PROMPT_SAMPLE_RATE = 8_000;
const BYTES_PER_SECOND = PROMPT_SAMPLE_RATE * 2;
export const PROMPT_LIMITS = Object.freeze({
  /** files per tenant */
  files: 200,
  minMs: 200,
  maxMs: 180_000,
  uploadBytes: 180 * BYTES_PER_SECOND + 64 * 1024,
});

export type PromptAudio =
  | { readonly ok: true; readonly wav: Buffer; readonly durationMs: number }
  | { readonly ok: false; readonly reason: 'AUDIO_INVALID' | 'AUDIO_TOO_LONG' };

const invalid = { ok: false, reason: 'AUDIO_INVALID' } as const;

/** A WAV file holding `samples` (8 kHz mono 16-bit little endian). */
export function promptWav(samples: Uint8Array): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(PROMPT_SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

export function readPromptAudio(file: Buffer): PromptAudio {
  if (
    file.length < 44 ||
    file.toString('latin1', 0, 4) !== 'RIFF' ||
    file.toString('latin1', 8, 12) !== 'WAVE'
  )
    return invalid;
  let offset = 12;
  let formatOk = false;
  while (offset + 8 <= file.length) {
    const id = file.toString('latin1', offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > file.length) return invalid;
    if (id === 'fmt ') {
      formatOk =
        size >= 16 &&
        file.readUInt16LE(start) === 1 &&
        file.readUInt16LE(start + 2) === 1 &&
        file.readUInt32LE(start + 4) === PROMPT_SAMPLE_RATE &&
        file.readUInt16LE(start + 14) === 16;
      if (!formatOk) return invalid;
    }
    if (id === 'data') {
      if (!formatOk || size % 2 !== 0) return invalid;
      const durationMs = Math.round((size / BYTES_PER_SECOND) * 1000);
      if (durationMs < PROMPT_LIMITS.minMs) return invalid;
      if (durationMs > PROMPT_LIMITS.maxMs) return { ok: false, reason: 'AUDIO_TOO_LONG' };
      return { ok: true, wav: promptWav(file.subarray(start, start + size)), durationMs };
    }
    offset = start + size + (size % 2);
  }
  return invalid;
}
