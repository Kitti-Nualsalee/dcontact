import assert from 'node:assert/strict';
import test from 'node:test';
import { PROMPT_LIMITS, promptWav, readPromptAudio } from './prompt-audio.js';

const seconds = (n: number) => Buffer.alloc(n * 16_000, 7);

test('keeps the samples and reports the length', () => {
  const file = promptWav(seconds(2));
  const audio = readPromptAudio(file);
  assert.ok(audio.ok);
  assert.equal(audio.durationMs, 2000);
  assert.deepEqual(audio.wav, file);
});

test('drops every chunk that is not audio, wherever it is', () => {
  const file = promptWav(seconds(1));
  const note = Buffer.from('LIST\x05\x00\x00\x00<a>hi\x00', 'latin1');
  const withNotes = Buffer.concat([
    file.subarray(0, 12),
    note,
    file.subarray(12),
    note,
    Buffer.from('trailing bytes'),
  ]);
  const audio = readPromptAudio(withNotes);
  assert.ok(audio.ok);
  assert.deepEqual(audio.wav, file);
});

test('refuses other formats, broken files, silence of no length and files that are too long', () => {
  const patched = (offset: number, value: number, bytes: 2 | 4 = 2) => {
    const file = promptWav(seconds(1));
    file.writeUIntLE(value, offset, bytes);
    return file;
  };
  const reason = (file: Buffer) => {
    const audio = readPromptAudio(file);
    return audio.ok ? 'OK' : audio.reason;
  };
  for (const file of [
    Buffer.alloc(0),
    Buffer.from('ID3 this is an mp3 file that somebody renamed to .wav by hand'),
    patched(20, 7), // mu-law
    patched(22, 2), // stereo
    patched(24, 44_100, 4),
    patched(34, 8),
    patched(40, 1_000_000, 4), // the data chunk says more than the file holds
    patched(40, 0xffffffff, 4),
    promptWav(seconds(1)).subarray(0, 5_000),
    promptWav(Buffer.alloc(100)),
    promptWav(Buffer.alloc(16_001)),
  ])
    assert.equal(reason(file), 'AUDIO_INVALID');
  assert.equal(reason(promptWav(seconds(PROMPT_LIMITS.maxMs / 1000 + 1))), 'AUDIO_TOO_LONG');
  assert.equal(reason(promptWav(seconds(PROMPT_LIMITS.maxMs / 1000))), 'OK');
});
