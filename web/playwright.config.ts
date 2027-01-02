import { defineConfig, devices } from '@playwright/test';

// A port of its own, so it never meets a server of `bun run dev`. Another checkout's run holds it too: `E2E_PORT` names another.
const PORT = process.env.E2E_PORT ?? '8797';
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
    env: { PORT },
    url: ADDRESS,
    reuseExistingServer: false,
  },
  projects: [
    // Without a graphics chip, Chromium paints the login's sky for seconds and the page stands still. Here it does without
    // one, as the app can. The phone and the speed tests paint it.
    { name: 'computer', use: { ...COMPUTER, launchOptions: { args: ['--disable-3d-apis'] } }, testIgnore: SPEED },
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
