import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PREFERENCES, parsePreferences } from './preferences';

test('the dark blue theme, Thai and vibration are the defaults', () => {
  assert.deepEqual(parsePreferences(null), { theme: 'dark', locale: 'th', vibrate: true });
  assert.deepEqual(parsePreferences('broken'), DEFAULT_PREFERENCES);
  assert.deepEqual(parsePreferences('[1]'), DEFAULT_PREFERENCES);
});

test('stored choices are kept and unknown values fall back one by one', () => {
  assert.deepEqual(parsePreferences('{"theme":"light","locale":"en","vibrate":false}'), {
    theme: 'light',
    locale: 'en',
    vibrate: false,
  });
  assert.deepEqual(
    parsePreferences('{"theme":"green","locale":"fr","vibrate":"yes"}'),
    DEFAULT_PREFERENCES,
  );
});
