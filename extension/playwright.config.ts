import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '../tests/e2e',
  outputDir: 'test-results',
  forbidOnly: !!process.env.CI,
  reporter: process.env.GCB_E2E_REPORT
    ? [['list'], ['json', { outputFile: process.env.GCB_E2E_REPORT }]]
    : 'list',
  timeout: 45_000,
  use: {
    headless: true,
    trace: 'retain-on-failure',
    viewport: { width: 1180, height: 760 },
    deviceScaleFactor: 2,
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    },
  },
});
