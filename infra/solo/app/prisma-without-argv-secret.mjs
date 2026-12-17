#!/usr/bin/env node
// `prisma migrate deploy` starts `schema-engine cli --datasource <DATABASE_URL> can-connect-to-database`, so the
// database password shows up in ps on the app VM. This runs a command that uses the Prisma CLI without that:
//
//   node infra/solo/app/prisma-without-argv-secret.mjs pnpm db:migrate
//
// Prisma itself gets DATABASE_URL without the password, and prisma-schema-engine.sh stands in for the schema engine:
// it skips the probe and gives the real engine the full URL through the environment.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const [command, ...args] = process.argv.slice(2);
const databaseUrl = process.env.DATABASE_URL;
if (!command || !databaseUrl) {
  console.error('usage: DATABASE_URL=... prisma-without-argv-secret.mjs <command> [args]');
  process.exit(64);
}

function schemaEngine() {
  if (process.env.SOLO_PRISMA_SCHEMA_ENGINE) return process.env.SOLO_PRISMA_SCHEMA_ENGINE;
  const root = resolve(import.meta.dirname, '../../..');
  const prisma = createRequire(join(root, 'packages/db/package.json')).resolve(
    'prisma/package.json',
  );
  const engines = dirname(createRequire(prisma).resolve('@prisma/engines/package.json'));
  // the install script downloads one engine, for the platform of the ops image
  const found = readdirSync(engines).filter((name) => /^schema-engine-[a-z0-9.-]+$/.test(name));
  if (found.length !== 1) {
    throw new Error(`expected one Prisma schema engine, found ${found.length}`);
  }
  return join(engines, found[0]);
}

let publicUrl;
try {
  publicUrl = new URL(databaseUrl);
} catch {
  // the message of the URL error would contain the input
  console.error('DATABASE_URL is not a URL');
  process.exit(64);
}
publicUrl.password = '';

const result = spawnSync(command, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    DATABASE_URL: publicUrl.href,
    SOLO_PRISMA_DATABASE_URL: databaseUrl,
    SOLO_PRISMA_SCHEMA_ENGINE: schemaEngine(),
    PRISMA_SCHEMA_ENGINE_BINARY: join(import.meta.dirname, 'prisma-schema-engine.sh'),
  },
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
