import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * #1125: images that copy operator scripts one file at a time must also copy the local modules those scripts import,
 * otherwise the job fails with ERR_MODULE_NOT_FOUND only at deploy time
 */
/** copied as data, never run: the LINE pilot registry digest reads the file (`LINE_PILOT_REGISTRY_PATH`, #565) */
const DATA_ONLY = new Set(['apps/api/Dockerfile:cxa-s2-readiness.mjs']);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function dockerfiles() {
  return readdirSync(join(root, 'apps'))
    .map((app) => join(root, 'apps', app, 'Dockerfile'))
    .filter((path) => existsSync(path));
}

/** the scripts/<name>.mjs files copied by each COPY into a scripts folder (not from another stage) */
function copiedScripts(dockerfile) {
  const copied = new Set();
  for (const line of readFileSync(dockerfile, 'utf8').split('\n')) {
    const match = /^COPY\s+(?!--from)(.+)$/.exec(line.trim());
    if (!match) continue;
    const parts = match[1].split(/\s+/);
    for (const source of parts.slice(0, -1))
      if (/^scripts\/[^/]+\.mjs$/.test(source)) copied.add(source.slice('scripts/'.length));
  }
  return copied;
}

function localImports(script) {
  const source = readFileSync(join(root, 'scripts', script), 'utf8');
  return [...source.matchAll(/^\s*import\s[^'"]*['"]\.\/([^'"]+\.mjs)['"]/gm)].map((m) => m[1]);
}

test('every script a Dockerfile copies has its local imports copied too', () => {
  const missing = [];
  for (const dockerfile of dockerfiles()) {
    const copied = copiedScripts(dockerfile);
    for (const script of copied)
      if (!DATA_ONLY.has(`${dockerfile.slice(root.length + 1)}:${script}`))
        for (const dependency of localImports(script))
          if (!copied.has(dependency))
            missing.push(`${dockerfile.slice(root.length + 1)}: ${script} -> ${dependency}`);
  }
  assert.deepEqual(missing, []);
});

test('the check sees the identity profile helper in both images that need it', () => {
  const byApp = (app) => copiedScripts(join(root, 'apps', app, 'Dockerfile'));
  assert.ok(byApp('platform-api').has('keycloak-identity-profile.mjs'));
  assert.ok(byApp('api').has('keycloak-identity-profile.mjs'));
});
