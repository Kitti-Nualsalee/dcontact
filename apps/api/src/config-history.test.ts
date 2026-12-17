import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { configChanges, parseConfigHistoryQuery } from './config-history.js';
import {
  CONFIG_AUDIT_SOURCES,
  CONFIG_HISTORY_MODULES,
  CONFIG_OBJECTS,
} from './config-history-sources.js';

const source = (id: string) => CONFIG_AUDIT_SOURCES.find((item) => item.id === id)!;

test('every module has a source and every source names things the page knows', () => {
  assert.deepEqual(
    new Set(CONFIG_AUDIT_SOURCES.map((item) => item.module)),
    new Set(CONFIG_HISTORY_MODULES),
  );
  assert.equal(
    new Set(CONFIG_AUDIT_SOURCES.map((item) => item.id)).size,
    CONFIG_AUDIT_SOURCES.length,
  );
  for (const item of CONFIG_AUDIT_SOURCES)
    for (const [, type] of Object.values(item.actions))
      assert.ok(Object.hasOwn(CONFIG_OBJECTS, type));
});

test('a secret or an unknown field never shows its value', () => {
  const changes = configChanges(source('line'), {
    before: { displayName: 'A', accessTokenHint: '1111', newSecret: 'x' },
    after: { displayName: 'B', accessTokenHint: '2222', newSecret: 'y' },
    keys: ['accessToken', 'displayName', 'newSecret'],
  });
  assert.deepEqual(changes, [
    { field: 'accessToken' },
    { field: 'displayName', before: 'A', after: 'B' },
    { field: 'other' },
  ]);
  assert.doesNotMatch(JSON.stringify(changes), /1111|2222|"x"|"y"/);
  assert.deepEqual(
    configChanges(source('line'), { before: {}, after: { newSecret: 'y' }, keys: ['newSecret'] }),
    [{ field: 'other' }],
  );
});

test('without a list of keys only the fields that differ are shown', () => {
  assert.deepEqual(
    configChanges(source('businessHours'), {
      before: { name: 'Office', timezone: 'Asia/Bangkok', weekly: [1] },
      after: { name: 'Office', timezone: 'Asia/Tokyo', weekly: [2] },
      keys: null,
    }),
    [{ field: 'timezone', before: 'Asia/Bangkok', after: 'Asia/Tokyo' }, { field: 'weekly' }],
  );
});

test('a setting nobody listed still shows as a change, a technical field does not', () => {
  const changes = (before: object | null, after: object) =>
    configChanges(source('queue'), { before, after, keys: null });
  assert.deepEqual(
    changes({ id: 1, recordingRetentionDays: 365 }, { id: 2, recordingRetentionDays: 30 }),
    [{ field: 'recordingRetentionDays', before: 365, after: 30 }],
  );
  assert.deepEqual(changes({ a: 1, priority: 1 }, { a: 2, priority: 2 }), [
    { field: 'priority', before: 1, after: 2 },
    { field: 'other' },
  ]);
  assert.deepEqual(changes(null, { requiredSkills: [] }), [{ field: 'requiredSkills' }]);
  // a new queue: the listed fields say enough
  assert.deepEqual(changes(null, { name: 'Q', channels: ['VOICE'] }), [
    { field: 'name', before: null, after: 'Q' },
  ]);
});

test('the query refuses what it cannot read', () => {
  assert.equal(parseConfigHistoryQuery({}).limit, 50);
  for (const query of [
    { module: 'governance' },
    { actorId: 'me' },
    { from: '2026-12-18' },
    { from: '2026-12-18T00:00:00Z', to: '2026-12-17T00:00:00Z' },
    { limit: '201' },
    { limit: '0' },
    { cursor: 'abc' },
    { cursor: Buffer.from('["2026-12-18","x"]').toString('base64url') },
    { module: ['routing'] },
  ])
    assert.throws(
      () => parseConfigHistoryQuery(query as Record<string, unknown>),
      JSON.stringify(query),
    );
});

test('the Console has a label in both languages for everything a source can send', () => {
  for (const language of ['th', 'en']) {
    const catalog = JSON.parse(
      readFileSync(
        join(__dirname, '../../console', `src/i18n/locales/${language}/config-history.json`),
        'utf8',
      ),
    ) as Record<'modules' | 'actions' | 'objects' | 'fields', Record<string, string>>;
    for (const item of CONFIG_AUDIT_SOURCES) {
      assert.ok(catalog.modules[item.module], item.module);
      for (const [action, type] of Object.values(item.actions)) {
        assert.ok(catalog.actions[action], `${item.id}: ${action}`);
        assert.ok(catalog.objects[type], `${item.id}: ${type}`);
      }
      for (const field of Object.keys(item.fields))
        assert.ok(catalog.fields[field], `${item.id}: ${field}`);
    }
    assert.ok(catalog.fields.other);
  }
});
