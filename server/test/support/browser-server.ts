// The server as it runs, on an empty data folder that goes with it, for the web app's browser tests (web/playwright.config.ts). It reaches nothing outside this
// machine: GitHub is answered here, and there is no sandbox and no model.

import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { answerFetch, start } from './server.ts';

const PORT = process.env.PORT ?? '';

const ANSWERS: Record<string, () => Response> = {
  'https://github.com/login/oauth/access_token': () => Response.json({ access_token: 'user', token_type: 'bearer' }),
  'https://api.github.com/user': () => Response.json({ id: 42, login: 'octo', name: 'Octo Cat' }),
};

answerFetch(({ url }) => ANSWERS[url]?.());
const folder = await mkdtemp(join(tmpdir(), 'cloud-swe-e2e-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit());

start(folder, {
  APP_URL: `http://localhost:${PORT}`,
  PORT,
  // Only so that a chat can be made. No message is sent in one.
  ANTHROPIC_API_KEY: 'none',
  DOCKER_SANDBOX_URL: 'http://127.0.0.1:9',
  DOCKER_SANDBOX_TOKEN: 'none',
});
