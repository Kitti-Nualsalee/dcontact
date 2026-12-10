import { defineConfig, devices } from '@playwright/test';

/** #1112 Phone calls on UAT Solo; run with scripts/solo-phone-trial.sh. Not in CI. */
export default defineConfig({
  testDir: './e2e-real',
  testMatch: ['phone-call-trial.spec.ts', 'phone-ui-trial.spec.ts', 'phone-inbound-trial.spec.ts'],
  outputDir: 'test-results-real',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.TRIAL_WORKSPACE,
    // a deployment whose hosts are not in DNS (UAT Solo is reached through a hosts entry)
    ignoreHTTPSErrors: Boolean(process.env.TRIAL_HOST_RULES),
    permissions: ['microphone'],
    locale: 'th-TH',
    viewport: { width: 1440, height: 900 },
    // a trace would keep the sign-in passwords
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        launchOptions: {
          args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            ...(process.env.TRIAL_HOST_RULES
              ? [`--host-resolver-rules=${process.env.TRIAL_HOST_RULES}`]
              : []),
          ],
        },
      },
    },
  ],
});
