import assert from 'node:assert/strict';
import test from 'node:test';
import { encodePromptWav, promptDuration, promptNameOf } from './flows/prompt-audio.js';

test('writes the 8 kHz mono 16-bit WAV the server accepts, with the channels mixed', () => {
  const left = new Float32Array(8_000).fill(0.5);
  const right = new Float32Array(8_000).fill(-0.25);
  left[0] = 3; // louder than full scale is clipped, not wrapped
  right[0] = 3;
  const file = Buffer.from(encodePromptWav([left, right]));
  // the same header as `promptWav` in apps/api/src/prompt-audio.ts
  assert.equal(
    file.subarray(0, 44).toString('hex'),
    '52494646a43e000057415645666d7420' + '1000000001000100401f0000803e00000200100064617461803e0000',
  );
  assert.equal(file.length, 44 + 16_000);
  assert.equal(file.readInt16LE(44), 32_767);
  assert.equal(file.readInt16LE(46), Math.round(0.125 * 32_767));
});

test('shows a length in minutes and offers a name from the file', () => {
  assert.equal(promptDuration(400), '0:01');
  assert.equal(promptDuration(65_000), '1:05');
  assert.equal(promptNameOf('main_menu  v2.final.mp3'), 'main menu v2.final');
});
