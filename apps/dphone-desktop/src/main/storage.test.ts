import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalStorage, type Encryption } from './storage.js';

/** reversible stand-in for the OS keychain: marks the bytes so a plain write would be noticed */
function fakeEncryption(available = true): Encryption {
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (value) => Buffer.from(`enc:${value}`),
    decryptStringAsync: async (value) => {
      const text = value.toString();
      if (!text.startsWith('enc:')) throw new Error('not encrypted');
      return { result: text.slice(4), shouldReEncrypt: false };
    },
  };
}

const defaults = {
  locale: 'th' as const,
  openAtLogin: false,
  theme: 'dark' as const,
  audioInput: '',
  audioOutput: '',
};

test('the refresh token is written encrypted and read back on the next start', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dphone-storage-'));
  const first = new LocalStorage(folder, fakeEncryption(), defaults);
  await first.loadSession();
  first.refreshTokens().save('refresh-1');
  first.refreshTokens().save('refresh-2');
  await first.flushed();
  assert.equal(readFileSync(join(folder, 'session.bin'), 'utf8'), 'enc:refresh-2');

  const second = new LocalStorage(folder, fakeEncryption(), defaults);
  await second.loadSession();
  assert.equal(second.refreshTokens().load(), 'refresh-2');

  second.refreshTokens().save(undefined);
  await second.flushed();
  assert.equal(existsSync(join(folder, 'session.bin')), false);
});

test('without OS encryption the token stays in memory only', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dphone-storage-'));
  const storage = new LocalStorage(folder, fakeEncryption(false), defaults);
  await storage.loadSession();
  storage.refreshTokens().save('refresh-1');
  await storage.flushed();
  assert.equal(storage.refreshTokens().load(), 'refresh-1');
  assert.equal(existsSync(join(folder, 'session.bin')), false);
});

test('settings and device ids are validated and kept per API origin', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dphone-storage-'));
  writeFileSync(
    join(folder, 'settings.json'),
    JSON.stringify({ locale: 'fr', openAtLogin: 'yes', devices: { a: 'not-a-uuid' } }),
  );
  const storage = new LocalStorage(folder, fakeEncryption(), defaults);
  assert.deepEqual(storage.appSettings(), defaults);
  assert.equal(storage.deviceId('a'), undefined);
  const id = '6F1C2E4A-1B2C-4D3E-8F90-123456789ABC';
  storage.setDeviceId('https://api.example.com', id);
  storage.setDeviceId('https://api.example.com', 'bad');
  assert.equal(storage.deviceId('https://api.example.com'), id.toLowerCase());
  assert.deepEqual(storage.updateSettings({ locale: 'en', openAtLogin: true }), {
    ...defaults,
    locale: 'en',
    openAtLogin: true,
  });
  const reopened = new LocalStorage(folder, fakeEncryption(), defaults);
  assert.equal(reopened.appSettings().locale, 'en');
  reopened.forgetDevice('https://api.example.com');
  assert.equal(reopened.deviceId('https://api.example.com'), undefined);
});

test('theme and audio devices are kept; values that are not valid are ignored', () => {
  const folder = mkdtempSync(join(tmpdir(), 'dphone-storage-'));
  const first = new LocalStorage(folder, fakeEncryption(), defaults);
  first.updateSettings({ theme: 'light', audioInput: 'mic-1', audioOutput: 'speaker-1' });
  first.updateSettings({ theme: 'pink' as never, audioInput: 7 as never });
  const { theme, audioInput, audioOutput } = new LocalStorage(
    folder,
    fakeEncryption(),
    defaults,
  ).appSettings();
  assert.deepEqual(
    { theme, audioInput, audioOutput },
    {
      theme: 'light',
      audioInput: 'mic-1',
      audioOutput: 'speaker-1',
    },
  );
});

test('#1340: the work session lease this app held is kept per user and forgotten on request', () => {
  const folder = mkdtempSync(join(tmpdir(), 'dphone-storage-'));
  const lease = '5f0f3a1e-2b55-4c1e-9d2a-0b1c2d3e4f50';
  const first = new LocalStorage(folder, fakeEncryption(), defaults);
  first.setOwnLease('https://api.example|ann', lease);
  first.setOwnLease('https://api.example|bob', 'not-a-uuid');
  const second = new LocalStorage(folder, fakeEncryption(), defaults);
  assert.equal(second.ownLease('https://api.example|ann'), lease);
  assert.equal(second.ownLease('https://api.example|bob'), undefined);
  second.setOwnLease('https://api.example|ann', null);
  assert.equal(
    new LocalStorage(folder, fakeEncryption(), defaults).ownLease('https://api.example|ann'),
    undefined,
  );
});
