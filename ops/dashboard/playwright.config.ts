import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright configuration for LangGraph Chat E2E tests.
 *
 * These tests require the full Docker stack to be running with VITE_USE_LANGGRAPH=true.
 * Run with: npx playwright test
 */
export default defineConfig({
  testDir: './e2e',

  // Run tests sequentially - chat state needs to be maintained between steps
  fullyParallel: false,

  // Fail fast on CI
  forbidOnly: !!process.env.CI,

  // Retry on CI
  retries: process.env.CI ? 2 : 0,

  // Single worker for sequential execution
  workers: 1,

  // HTML reporter for detailed results
  reporter: 'html',

  // 2 minute timeout per test - LLM responses can be slow
  timeout: 120000,

  // Expect timeout for assertions
  expect: {
    timeout: 30000,
  },

  use: {
    baseURL: 'http://localhost:3001',

    // Collect trace on first retry
    trace: 'on-first-retry',

    // Record video on failure
    video: 'retain-on-failure',

    // Screenshot on failure
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  // Start the dev server automatically if not already running
  webServer: {
    command: 'VITE_USE_LANGGRAPH=true npm run dev',
    url: 'http://localhost:3001',
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
});
