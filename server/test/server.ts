/**
 * Path: server/test/server.ts
 * Used by: server/test/{account.test,attachment-files.test,auth.test,environments.test,models.test,rig}.ts.
 * Purpose: The real server in this process, on a free port over a temporary data folder, with a signed-in client and every request it makes to the internet answered by the test.
 */

import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../src/app.ts';
import { readEnv } from '../src/env.ts';
import { Services } from '../src/services.ts';

const ALLOWED_USER_ID = '42';

/** The signed-in test client's bearer token, good on every test server. */
export const token = randomBytes(32).toString('base64url');

/** Answers a request the server sends to the internet, or undefined when it doesn't know the address. */
export type Outbound = (request: Request) => Promise<Response | undefined> | Response | undefined;

type Settings = Readonly<Record<string, string>>;

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const settings = {
  MASTER_KEY: randomBytes(32).toString('hex'),
  APP_URL: 'https://cloud-swe.test',
  PORT: '0',
  GITHUB_ALLOWED_USER_ID: ALLOWED_USER_ID,
  GITHUB_APP_CLIENT_ID: 'app-client-id',
  GITHUB_APP_CLIENT_SECRET: 'app-client-secret',
  GITHUB_APP_PRIVATE_KEY: privateKey,
  WORKSPACE_BACKEND: 'docker',
  WORKSPACE_TEMPLATES: 'base',
  MODEL_ID: 'claude-haiku-5-5',
} satisfies Settings;

const realFetch = globalThis.fetch;

/** Sends every request but those to this machine to `outbound`. One nobody answers fails the call that made it. */
function answerFetch(outbound: Outbound) {
  const answered = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);

    if (new URL(request.url).hostname === '127.0.0.1') return realFetch(input, init);
    const response = await outbound(request);

    if (!response) throw new Error(`The test has no answer for ${request.method} ${request.url}`);

    return response;
  };

  globalThis.fetch = Object.assign(answered, { preconnect: realFetch.preconnect });
}

function start(dataDir: string, overrides: Settings) {
  const services = new Services(readEnv({ ...settings, DATA_DIR: dataDir, ...overrides }));
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(services).fetch });

  return { services, server };
}

/** Signs the test client in, as GitHub sign-in would. */
function signIn({ db }: Services) {
  const now = Date.now();
  db.sql
    .query('INSERT INTO auth_sessions (token_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(createHash('sha256').update(token).digest('base64url'), ALLOWED_USER_ID, now, now + 30 * 86_400_000);
}

/** Starts a server. `overrides` are settings as the environment would give them. */
export async function testServer(overrides: Settings = {}, outbound: Outbound = () => undefined) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-server-'));
  answerFetch(outbound);
  let running = start(dataDir, overrides);
  signIn(running.services);

  const stop = async () => {
    await running.server.stop(true);
    await running.services.close();
  };

  return {
    dataDir,
    services: () => running.services,
    url: (path: string) => new URL(path, running.server.url).href,

    /** Stops the server and starts another over the same data, as a restart or a changed setting would. */
    async restart(changed: Settings = overrides) {
      await stop();
      running = start(dataDir, changed);
    },

    async close() {
      await stop();
      globalThis.fetch = realFetch;
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export type TestServer = Awaited<ReturnType<typeof testServer>>;
