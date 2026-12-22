/**
 * Path: server/test/runtime.ts
 * Used by: server/test/{account.test,anthropic-live.test,auth.test,browser.test,credentials.test,e2b-live.test,egress.test,environments.test,git-env,github-live.test,lifecycle-rig,messages.test,network-proxy.test,revyl.test,rig,secret-requests.test,session-list.test,sessions.test,sse-disconnect.test,tool-images.test}.ts.
 * Purpose: Starts the built Worker in Miniflare with test bindings and a signed-in client.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { setTimeout } from 'node:timers/promises';

import { Miniflare, type MiniflareOptions, type Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';

const template = 'base';

/**
 * The signed-in test account's bearer token, which the test entry registers. Random for each test process, so a Worker a
 * tunnel exposes (bun run test --e2b --github) accepts no token written in this repository.
 */
export const token = randomBytes(32).toString('hex');

/** The model the Worker is configured with when a test sets no MODEL_ID. */
export const configuredModel = { provider: 'anthropic', id: 'claude-haiku-5-5' } as const;

/** What `/test/sessions/:sessionId/print` makes that session's Thread print. */
export const PRINT_CONTROL = 'Thread positive control';

// The test entry signs the personal account in, as GitHub sign-in would, so tests can use a fixed bearer token.
const signedInEntry = `
  import app, { CatalogV2 as Catalog, SessionThreadV2 as SessionThread } from './index.js';
  export * from './index.js';

  // Test-only: how many Thread and Credentials stubs the Worker and the Catalog asked for, read at /test/stub-calls.
  const stubCalls = { worker: { THREADS: 0, CREDENTIALS: 0 }, catalog: { THREADS: 0, CREDENTIALS: 0 } };

  function countedStubs(env, tally) {
    const count = (name) => ({
      idFromName: (id) => env[name].idFromName(id),
      get: (id) => {
        tally[name]++;

        return env[name].get(id);
      },
    });

    return { ...env, THREADS: count('THREADS'), CREDENTIALS: count('CREDENTIALS') };
  }

  // Test-only: while set (POST /test/r2-deletes with 'fail' or 'ok'), every Thread's and the Catalog's R2 deletes, and
  // the lists that find what to delete, throw.
  let r2DeletesFail = false;

  const failingDeletes = (bucket) =>
    new Proxy(bucket, {
      get(target, name) {
        if (name === 'delete' || name === 'list') {
          return (arg) => (r2DeletesFail ? Promise.reject(new Error('R2 is down')) : target[name](arg));
        }

        const value = target[name];

        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  export class CatalogV2 extends Catalog {
    constructor(ctx, env) {
      super(ctx, countedStubs({ ...env, ATTACHMENTS: failingDeletes(env.ATTACHMENTS) }, stubCalls.catalog));
    }

    // Test-only: a session's deletion tombstone as stored, read at /test/deletions/<sessionId>.
    async storedDeletion(sessionId) {
      return (await this.ctx.storage.get('deleted:' + sessionId)) ?? null;
    }

    // Test-only: what the passing of time does to a sandbox, now: it is idle past the delete limit, and the sweep wakes.
    async expireWorkspace(workspaceId) {
      const key = 'workspace:' + workspaceId;
      await this.ctx.storage.put(key, { ...(await this.ctx.storage.get(key)), lastActiveAt: new Date(0).toISOString() });
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  // Test-only: counts a Thread's calls to the Catalog and Credentials objects, by method.
  const counted = (namespace, calls, prefix) => ({
    idFromName: (name) => namespace.idFromName(name),
    get: (id) =>
      new Proxy(namespace.get(id), {
        get(stub, method) {
          const value = stub[method];

          if (typeof method !== 'string' || method === 'then' || typeof value !== 'function') return value;

          return (...args) => {
            calls[prefix + method] = (calls[prefix + method] ?? 0) + 1;

            // An RPC method's own .apply would be sent as a remote call.
            return Reflect.apply(value, stub, args);
          };
        },
      }),
  });

  export class SessionThreadV2 extends SessionThread {
    constructor(ctx, env) {
      const calls = {};
      super(ctx, {
        ...env,
        CATALOG: counted(env.CATALOG, calls, 'catalog.'),
        CREDENTIALS: counted(env.CREDENTIALS, calls, 'credentials.'),
        ATTACHMENTS: failingDeletes(env.ATTACHMENTS),
      });
      this.calls = calls;
    }

    crossObjectCalls() {
      return { ...this.calls };
    }

    // Test-only: a line printed from inside the Thread, the positive control of a test that reads workerd's output.
    printControl() {
      console.error('${PRINT_CONTROL}');
    }

    // Test-only: when the Thread's alarm fires next, or null. While Lifecycle drives a job's tick it holds agents' 30 s
    // deadman alarm instead of the next tick's time.
    nextAlarm() {
      return this.ctx.storage.getAlarm();
    }

    // Test-only: records a checkout the agent made itself as the session's base repository, as a clone would.
    async registerTestRepo({ url, path }) {
      await this.ctx.storage.put('repos', [{ url, path, base: true }]);
    }

    // Test-only: seeds a prepared message intent without submitting it to Pi, simulating a crash between the two writes.
    async seedPreparedMessage(operation) {
      await this.ctx.storage.transaction(async (tx) => {
        await tx.put('message:' + operation.request.operationId, operation);
        const existing = (await tx.get('currentMessage'))?.conversations ?? {};
        await tx.put('currentMessage', {
          conversations: { ...existing, [operation.receipt.conversationId]: operation.request.operationId },
        });
      });
    }
  }

  const callsTest = new RegExp('^/test/sessions/([^/]+)/calls$');
  const printTest = new RegExp('^/test/sessions/([^/]+)/print$');
  const seedPreparedTest = new RegExp('^/test/sessions/([^/]+)/seed-prepared-message$');
  const repoTest = new RegExp('^/test/sessions/([^/]+)/repo$');
  const alarmTest = new RegExp('^/test/sessions/([^/]+)/alarm$');

  const deletionTest = new RegExp('^/test/deletions/([^/]+)$');
  const expireTest = new RegExp('^/test/workspaces/([^/]+)/expire$');

  const user = { id: '42', name: 'Octo Cat', email: '42+octo@users.noreply.github.com', githubId: '42' };

  async function signIn(env) {
    const credentials = env.CREDENTIALS.get(env.CREDENTIALS.idFromName('personal'));
    const now = new Date();
    const session = {
      id: 'test-session', token: '${token}', userId: user.id, createdAt: now, updatedAt: now,
      expiresAt: new Date(now.getTime() + 864e5),
    };
    await credentials.authSet('${token}', JSON.stringify({ session, user }), 86400);
    await credentials.setGitHubIdentity({ login: 'octo', name: user.name, email: user.email });
  }

  let signedIn;

  export default {
    async fetch(request, env, context) {
      await (signedIn ??= signIn(env));
      const { pathname } = new URL(request.url);
      const calls = callsTest.exec(pathname);

      if (calls) return Response.json(await env.THREADS.get(env.THREADS.idFromName(calls[1])).crossObjectCalls());
      const print = printTest.exec(pathname);

      if (print) {
        await env.THREADS.get(env.THREADS.idFromName(print[1])).printControl();

        return new Response(null, { status: 204 });
      }

      const seedPrepared = seedPreparedTest.exec(pathname);

      if (seedPrepared) {
        await env.THREADS.get(env.THREADS.idFromName(seedPrepared[1])).seedPreparedMessage(await request.json());

        return new Response(null, { status: 204 });
      }

      const repo = repoTest.exec(pathname);

      if (repo) {
        await env.THREADS.get(env.THREADS.idFromName(repo[1])).registerTestRepo(await request.json());

        return new Response(null, { status: 204 });
      }

      const alarm = alarmTest.exec(pathname);

      if (alarm) return Response.json({ alarm: await env.THREADS.get(env.THREADS.idFromName(alarm[1])).nextAlarm() });

      if (pathname === '/test/stub-calls') return Response.json(stubCalls);
      const deletion = deletionTest.exec(pathname);

      if (deletion) {
        const catalog = env.CATALOG.get(env.CATALOG.idFromName('personal'));

        return Response.json(await catalog.storedDeletion(deletion[1]));
      }

      const expire = expireTest.exec(pathname);

      if (expire) {
        await env.CATALOG.get(env.CATALOG.idFromName('personal')).expireWorkspace(expire[1]);

        return new Response(null, { status: 204 });
      }

      if (pathname === '/test/r2-deletes') {
        r2DeletesFail = (await request.text()) === 'fail';

        return new Response(null, { status: 204 });
      }

      return app.fetch(request, countedStubs(env, stubCalls.worker), context);
    },
  };
`;

/** Sends a Worker's request on to the real network, streaming the answer: E2B holds a command's response open. */
export async function forwardOutbound(request: WorkerRequest) {
  const response = await fetch(request.url, {
    method: request.method,
    headers: [...request.headers],
    body: request.method === 'GET' ? undefined : await request.arrayBuffer(),
  });

  // Fetch has already decompressed the body.
  const headers: [string, string][] = [];

  response.headers.forEach((value, name) => {
    if (name !== 'content-encoding' && name !== 'content-length') headers.push([name, value]);
  });

  // SAFETY: Node's fetch and Miniflare type the same web stream differently.
  const body = response.body as NodeReadableStream<Uint8Array> | null;

  return new WorkerResponse(body, { status: response.status, headers });
}

/**
 * A 200 whose body sends `chunks` and then fails. Miniflare ends a broken handler body cleanly, so the cut is made real: a
 * declared length the body never reaches, on a connection that closes after it, ends early for the Worker.
 */
export function cutResponse(chunks: readonly string[]) {
  let sent = 0;

  const body = new NodeReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = chunks[sent++];

      if (chunk === undefined) controller.error(new Error('upstream died'));
      else controller.enqueue(new TextEncoder().encode(chunk));
      await setTimeout(50);
    },
  });

  return new WorkerResponse(body, { status: 200, headers: { 'Content-Length': '1000000', Connection: 'close' } });
}

/**
 * A root-only egress setup request (the daemon config write or its apply), which the plain double can't run: its parsed
 * body and the daemon config it carries. Undefined for any other request.
 */
export function rootSetup(method: string, path: string, text: string) {
  if (method !== 'POST' || !/\/(file|exec)$/.test(path)) return undefined;
  const body = JSON.parse(text);

  if (body.user !== 'root') return undefined;

  return {
    body,
    egress: String(body.path).endsWith('egress.json.next') ? JSON.parse(body.content) : undefined,
    reply: path.endsWith('/exec') ? { exitCode: 0, stdout: 'applied\n' } : { written: true },
  };
}

type WorkerDev = MiniflareOptions['workers'][number]['dev'];

export type RuntimeOptions = {
  /** Worker bindings over the test defaults. */
  bindings?: Record<string, string>;
  /** Where the Worker's outbound requests go. */
  dev?: WorkerDev;
  /** When set, the account Credentials DO runs in its own Worker, and fails while this fetcher answers 'down'. */
  credentialsSwitch?: WorkerDev;
  /** Listen on all interfaces so a sandbox container can call the Worker (the Git proxy tests). */
  listen?: { host: string; port: number };
  workers?: MiniflareOptions['workers'];
};

export function runtime(
  storage: string,
  { bindings: overrides = {}, dev, credentialsSwitch, listen, workers: additionalWorkers = [] }: RuntimeOptions = {},
) {
  const values = {
    BETTER_AUTH_SECRET: 'integration-test-secret-integration-test-secret',
    GITHUB_ALLOWED_USER_ID: '42',
    GITHUB_APP_CLIENT_ID: 'unused-in-most-tests',
    GITHUB_APP_CLIENT_SECRET: 'unused-in-most-tests',
    GITHUB_APP_PRIVATE_KEY: 'unused-in-most-tests',
    GITHUB_TOKEN_RELAY_URL: 'https://relay.test',
    GITHUB_TOKEN_RELAY_KEY: 'unused-in-most-tests',
    PUBLIC_URL: 'http://127.0.0.1',
    ATTACHMENTS_PUBLIC_URL: 'https://attachments.test',
    // The first is what a session without a template gets, so it must be one E2B really has.
    WORKSPACE_TEMPLATES: `${template},other`,
    MODEL_ID: configuredModel.id,
    // Docker unless a test asks otherwise: --e2b must reach a real provider only from tests written for one.
    WORKSPACE_BACKEND: 'docker',
    DOCKER_SANDBOX_URL: process.env.DOCKER_SANDBOX_URL ?? 'http://sandbox:9000',
    DOCKER_SANDBOX_TOKEN: process.env.DOCKER_SANDBOX_TOKEN ?? '',
    E2B_API_KEY: process.env.E2B_API_KEY ?? '',
    ...overrides,
  };

  return new Miniflare({
    ...listen,
    resourcePersistencePath: storage,
    unsafeInspectDurableObjects: true,
    workers: [
      {
        dev,
        config: {
          name: 'cloud-swe-server',
          compatibilityDate: '2026-10-29',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'signed-in.js',
            modules: {
              'signed-in.js': { type: 'esm', contents: signedInEntry },
              'index.js': { type: 'esm', contents: readFileSync('dist/index.js', 'utf8') },
              // Wrangler emits each Markdown prompt as its own text module beside the bundle.
              ...Object.fromEntries(
                readdirSync('dist')
                  .filter((file) => file.endsWith('.md'))
                  .map((file) => [file, { type: 'text' as const, contents: readFileSync(`dist/${file}`, 'utf8') }]),
              ),
            },
          },
          exports: {
            CatalogV2: { type: 'durable-object', storage: 'sqlite' },
            SessionThreadV2: { type: 'durable-object', storage: 'sqlite' },
            Credentials: { type: 'durable-object', storage: 'sqlite' },
          },
          env: {
            CODEMODE: { type: 'durable-object', worker: 'cloud-swe-codemode', exportName: 'CodemodeSandbox' },
            CREDENTIALS: {
              type: 'durable-object',
              worker: credentialsSwitch ? 'cloud-swe-credentials' : 'cloud-swe-server',
              exportName: 'Credentials',
            },
            CATALOG: { type: 'durable-object', worker: 'cloud-swe-server', exportName: 'CatalogV2' },
            THREADS: { type: 'durable-object', worker: 'cloud-swe-server', exportName: 'SessionThreadV2' },
            ATTACHMENTS: { type: 'r2', name: 'cloud-swe-attachments' },
            ...Object.fromEntries(
              Object.entries(values).map(([key, value]) => [
                key,
                { type: 'json', value } satisfies { type: 'json'; value: string },
              ]),
            ),
          },
        },
      },
      {
        config: {
          name: 'cloud-swe-codemode',
          compatibilityDate: '2026-10-29',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'codemode.js',
            modules: {
              'codemode.js': { type: 'esm', contents: readFileSync('dist/codemode/codemode.js', 'utf8') },
              ...Object.fromEntries(
                readdirSync('dist/codemode')
                  .filter((name) => name.endsWith('.wasm'))
                  .map((name) => [
                    name,
                    { type: 'wasm', contents: readFileSync('dist/codemode/' + name) } satisfies {
                      type: 'wasm';
                      contents: Uint8Array;
                    },
                  ]),
              ),
            },
          },
          exports: { CodemodeSandbox: { type: 'durable-object', storage: 'sqlite' } },
        },
      },
      ...(credentialsSwitch ? [switchedCredentials(credentialsSwitch)] : []),
      ...additionalWorkers,
    ],
  });
}

function switchedCredentials(dev: NonNullable<MiniflareOptions['workers'][number]['dev']>) {
  const contents = `
    import { DurableObject } from 'cloudflare:workers';

    export class Credentials extends DurableObject {
      async modelKey() {
        if (await (await fetch('http://switch/')).text() === 'down') throw new Error('credentials unavailable');

        return 'fake-key';
      }

      async authGet(key) {
        if (key !== '${token}') return null;
        const now = new Date();

        return JSON.stringify({
          session: {
            id: 'test-session', token: '${token}', userId: '42', createdAt: now, updatedAt: now,
            expiresAt: new Date(now.getTime() + 864e5),
          },
          user: { id: '42', name: 'Octo Cat', email: '42+octo@users.noreply.github.com', githubId: '42' },
        });
      }

      async authSet() {}

      async setGitHubIdentity() {}

      // Sign-in never stored a profile here.
      async githubIdentity() {
        return undefined;
      }
    }

    export default { fetch: () => new Response('unused') };
  `;

  return {
    dev,
    config: {
      name: 'cloud-swe-credentials',
      compatibilityDate: '2026-10-29',
      manifest: { mainModule: 'credentials.js', modules: { 'credentials.js': { type: 'esm', contents } } },
      exports: { Credentials: { type: 'durable-object', storage: 'sqlite' } },
    },
  } satisfies MiniflareOptions['workers'][number];
}
