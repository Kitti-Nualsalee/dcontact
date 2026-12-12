import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VoiceDevice } from './device-api.js';
import { preselectDevice, rememberDevice, rememberedDeviceId } from './device-choice.js';

const device = (deviceId: string, extra: Partial<VoiceDevice> = {}): VoiceDevice => ({
  deviceId,
  kind: 'desktop',
  label: deviceId,
  appVersion: '1.0.0',
  online: true,
  status: null,
  attached: false,
  lastSeenAt: '2026-12-12T00:00:00.000Z',
  ...extra,
});

test('the attached device wins over the remembered one', () => {
  const devices = [device('a'), device('b', { attached: true })];
  assert.equal(preselectDevice(devices, 'a'), 'b');
});

test('the remembered device is preselected while it is online', () => {
  assert.equal(preselectDevice([device('a'), device('b')], 'b'), 'b');
  assert.equal(preselectDevice([device('a'), device('b', { online: false })], 'b'), 'a');
});

test('several online devices and no memory leave the choice to the Agent', () => {
  assert.equal(preselectDevice([device('a'), device('b')], null), undefined);
  assert.equal(preselectDevice([device('a')], null), 'a');
});

test('an offline device is never preselected, attached or not', () => {
  assert.equal(preselectDevice([device('a', { online: false, attached: true })], 'a'), undefined);
  assert.equal(preselectDevice([], 'a'), undefined);
});

test('the pick is remembered per browser and unreadable storage is ignored', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  } as unknown as Storage;
  rememberDevice('desk-1', () => storage);
  assert.equal(
    rememberedDeviceId(() => storage),
    'desk-1',
  );
  assert.equal(
    rememberedDeviceId(() => {
      throw new Error('blocked');
    }),
    null,
  );
});
