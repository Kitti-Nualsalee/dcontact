/**
 * #1186: the built extension in a real Chrome against a fake Hub and a fake Keycloak: it signs in through
 * chrome.identity, reaches the Hub as `chrome-extension`, passes the device contract, keeps its sign-in over a reload
 * and has no token on disk. `pnpm dphone:extension:acceptance`
 *
 * Not covered: an incoming call. That needs SIP; the contract case for it runs in client.test.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { DEVICE_CONTRACT_CASES, FakeHub, runDeviceContractCase } from '@d-contact/device-protocol';
import { DEVICE_SOCKET_PATH } from '@d-contact/device-protocol/protocol';
import { FakeKeycloak } from '../src/dphone-extension/fake-keycloak.js';

const ID = 'cfcojcndihdelcinklfnpneennghhcjl';
const PAGE = `chrome-extension://${ID}/extension.html`;
const TOKEN = 'contract-token';
const work = mkdtempSync(join(tmpdir(), 'dphone-extension-'));
const shots = process.env.D_PHONE_SHOTS;

/** the address of the Hub is built in, and the contract starts a Hub per case: this stands in between */
async function relay() {
  let target = 0;
  const { connect } = await import('node:net');
  const server = createServer((from) => {
    from.on('error', () => undefined);
    if (!target) return void from.destroy();
    const to = connect(target, '127.0.0.1');
    to.on('error', () => from.destroy());
    from.on('close', () => to.destroy());
    to.on('close', () => from.destroy());
    from.pipe(to).pipe(from);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    to: (url: string | undefined) => (target = url ? Number(new URL(url).port) : 0),
    close: () => server.close(),
  };
}

function build(outDir: string, hub?: { apiPort: number; issuer: string }) {
  execFileSync('pnpm', ['exec', 'vite', 'build', '--config', 'vite.dphone-extension.config.ts'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      D_PHONE_API_URL: hub ? `http://127.0.0.1:${hub.apiPort}` : '',
      D_PHONE_OIDC_ISSUER: hub?.issuer ?? '',
      D_PHONE_OUT_DIR: outDir,
    },
  });
}

function open(extension: string, profile: string): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
    ],
  });
}

const files = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(folder, entry.name))
      : entry.isFile()
        ? [join(folder, entry.name)]
        : [],
  );

const keycloak = await FakeKeycloak.start();
keycloak.state.accessToken = TOKEN;
const hubRelay = await relay();
let context: BrowserContext | undefined;
try {
  const extension = join(work, 'extension');
  const profile = join(work, 'profile');
  build(extension, { apiPort: hubRelay.port, issuer: keycloak.issuer });
  context = await open(extension, profile);
  const shot = async (page: Page, name: string) => {
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
  };

  const hub = await FakeHub.start();
  hubRelay.to(hub.url);
  let page = await context.newPage();
  await page.goto(PAGE);
  const signIn = page.locator('.dp-actions button').first();
  await signIn.waitFor();
  assert.deepEqual(keycloak.state.prompts, ['none']);
  await shot(page, 'signed-out');
  const [popup] = await Promise.all([context.waitForEvent('page'), signIn.click()]);
  await popup.locator('#sign-in').click();
  const hello = await hub.waitFor((frame) => frame.type === 'hello', 10_000);
  assert.ok(hello.type === 'hello');
  assert.equal(hello.kind, 'chrome-extension');
  assert.equal(hello.accessToken, TOKEN);
  assert.deepEqual([...keycloak.state.origins], [`chrome-extension://${ID}`]);
  await page.getByText('Name somchai').waitFor();
  await shot(page, 'signed-in');
  await page.close();
  await hub.stop();
  hubRelay.to(undefined);

  for (const contractCase of DEVICE_CONTRACT_CASES) {
    if (contractCase.needsCall) {
      console.log(`SKIP ${contractCase.name} (needs SIP)`);
      continue;
    }
    await runDeviceContractCase(contractCase, async ({ url, accessToken }) => {
      assert.equal(accessToken, TOKEN);
      hubRelay.to(url);
      page = await context!.newPage();
      await page.goto(PAGE);
      return {
        stop: async () => {
          hubRelay.to(undefined);
          await page.close();
        },
        ring: async () => undefined,
      };
    });
    console.log(`PASS ${contractCase.name}`);
  }
  // every page after the first came in without asking anybody
  assert.deepEqual(keycloak.state.prompts, ['none', null]);

  const first = await context.newPage();
  await first.goto(PAGE);
  await first.getByText('Name somchai').waitFor();
  const second = await context.newPage();
  await second.goto(PAGE);
  await second.locator('[data-status="duplicate"]').waitFor();
  await shot(second, 'duplicate');
  // the second tab takes over when the first one goes
  await first.close();
  await second.getByText('Name somchai').waitFor();
  await context.close();
  context = undefined;
  const leaked = files(profile).filter((file) =>
    /refresh-\d|contract-token/.test(readFileSync(file, 'latin1')),
  );
  assert.deepEqual(leaked, [], 'a token is on disk');

  // Chrome starts again: the memory is gone, the SSO session of the browser signs in
  context = await open(extension, profile);
  page = await context.newPage();
  await page.goto(PAGE);
  await page.getByText('Name somchai').waitFor();
  assert.deepEqual(keycloak.state.prompts, ['none', null, 'none']);
  await page.locator('.dp-actions button', { hasText: 'ออกจากระบบ' }).click(); // allow-thai: the button under test
  await page.getByText('Name somchai').waitFor({ state: 'detached' });
  assert.equal(keycloak.state.revoked.length, 1);
  await context.close();

  // without a Hub: the extension Workspace controls, with the same page and no sign-in of its own
  const controlled = join(work, 'controlled');
  build(controlled);
  context = await open(controlled, join(work, 'controlled-profile'));
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  page = await context.newPage();
  await page.goto(new URL('extension.html', worker.url()).href);
  await page.locator('[data-status="waiting"]').waitFor();
  console.log('DPHONE_EXTENSION_ACCEPTANCE_PASS');
} finally {
  await context?.close();
  hubRelay.close();
  await keycloak.stop();
  rmSync(work, { recursive: true, force: true });
}
