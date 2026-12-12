import { defineConfig } from '@playwright/test'

/**
 * Browser-level config for isolated editor renderer fixtures.
 *
 * These checks do not launch a desktop host. Run with: `pnpm run test:e2e`.
 */
export default defineConfig({
  testDir: '.',
  outputDir: './test-results',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { outputFolder: './playwright-report', open: 'never' }]],
})
