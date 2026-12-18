import assert from 'node:assert/strict';
import test from 'node:test';
import en from '../locales/en/desktop.json';
import th from '../locales/th/desktop.json';
import { wrapupKeys } from './wrapup-wording';

test('#1340: a chat wrap-up uses chat wording, a call keeps the call wording', () => {
  assert.deepEqual(wrapupKeys(true), { title: 'wrapup.titleChat', notice: 'wrapup.noticeChat' });
  assert.deepEqual(wrapupKeys(false), { title: 'wrapup.title', notice: 'wrapup.notice' });
  assert.deepEqual(wrapupKeys(undefined), wrapupKeys(false));
});

test('#1340: the chat wording exists in both languages and avoids the call words', () => {
  for (const catalog of [th, en]) {
    assert.ok(catalog.wrapup.titleChat);
    assert.ok(catalog.wrapup.noticeChat);
    assert.notEqual(catalog.wrapup.titleChat, catalog.wrapup.title);
  }
  assert.doesNotMatch(th.wrapup.noticeChat, /สาย/); // allow-thai: the Thai word for call must not appear in the chat notice
});
