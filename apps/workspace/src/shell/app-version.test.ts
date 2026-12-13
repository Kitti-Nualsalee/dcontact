import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { entryScriptOf, isNewBuild } from './app-version.js';

const base = 'https://workspace.example.test/?tenant=demo';

test('the entry of a built document is its module script', () => {
  const html =
    '<!doctype html><head><script type="module" crossorigin src="/assets/index-AbC123.js"></script>' +
    '<link rel="modulepreload" href="/assets/vendor-x.js"></head>';
  assert.equal(entryScriptOf(html, base), '/assets/index-AbC123.js');
});

test('the dev client is skipped and a relative entry resolves against the page', () => {
  const html =
    '<script type="module" src="/@vite/client"></script><script type="module" src="./src/main.tsx"></script>';
  assert.equal(entryScriptOf(html, 'https://host.test/workspace/'), '/workspace/src/main.tsx');
});

test('a document without a module script has no entry', () => {
  assert.equal(entryScriptOf('<html><body>maintenance</body></html>', base), undefined);
  assert.equal(entryScriptOf('<script src="/legacy.js"></script>', base), undefined);
});

test('a module script of another origin, such as an extension, is not the entry', () => {
  const html =
    '<script type="module" src="chrome-extension://abc/inject.js"></script>' +
    '<script type="module" src="https://cdn.example.test/x.js"></script>' +
    '<script type="module" src="/assets/index-AbC123.js"></script>';
  assert.equal(entryScriptOf(html, base), '/assets/index-AbC123.js');
});

test('an entry in another folder (a maintenance page) is not a new build', () => {
  assert.equal(isNewBuild('/assets/index-a.js', '/maintenance/app.js'), false);
});

test('only two known, different entries mean a new build', () => {
  assert.equal(isNewBuild('/assets/index-a.js', '/assets/index-b.js'), true);
  assert.equal(isNewBuild('/assets/index-a.js', '/assets/index-a.js'), false);
  assert.equal(isNewBuild('/assets/index-a.js', undefined), false);
  assert.equal(isNewBuild(undefined, '/assets/index-b.js'), false);
});
