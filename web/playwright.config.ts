import { defineConfig, devices } from '@playwright/test';

// A port of its own, so it never meets a server of `bun run dev`.
const PORT = 8797;
const ADDRESS = `http://localhost:${PORT}`;
const COMPUTER = devices['Desktop Chrome'];
const PHONE = devices['iPhone 15'];
const SPEED = 'speed.e2e.ts';
const isCI = Boolean(process.env.CI);

/** Runs the built app on a real server (server/test/support/browser-server.ts), at a phone's and a computer's width, in both their engines. */
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.ts',
  outputDir: '.playwright',
  forbidOnly: isCI,
  fullyParallel: true,
  timeout: 15_000,
  reporter: 'list',
  use: { baseURL: ADDRESS, trace: 'retain-on-failure' },
  webServer: {
    command: 'bun ../server/test/support/browser-server.ts',
    env: { PORT: String(PORT) },
    url: ADDRESS,
    reuseExistingServer: false,
  },
  projects: [
    { name: 'computer', use: COMPUTER, testIgnore: SPEED },
    { name: 'phone', use: PHONE, testIgnore: SPEED },
    // What measures time runs last, one test after another, with the machine to itself.
    {
      name: 'computer speed',
      use: COMPUTER,
      testMatch: SPEED,
      fullyParallel: false,
      dependencies: ['computer', 'phone'],
    },
    { name: 'phone speed', use: PHONE, testMatch: SPEED, fullyParallel: false, dependencies: ['computer speed'] },
  ],
});
