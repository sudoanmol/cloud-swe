import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { SessionId, WorkspaceId } from '@cloud-swe/protocol';
import {
  AuthenticationError,
  FileNotFoundError,
  InvalidArgumentError,
  NotEnoughSpaceError,
  Sandbox,
  SandboxError,
  SandboxNotFoundError,
} from 'e2b';

import { inspectWorkspace, listSandboxes, openSandbox } from '../../src/sandboxes/index.ts';
import { FileError, MAX_TRANSFER_BYTES, type ProviderKeys } from '../../src/sandboxes/provider.ts';
import { SessionCreation } from '../../src/sandboxes/store.ts';
import { vm } from '../../src/sandboxes/vm.ts';
import { waitFor } from '../support/rig.ts';
import { provisionWorkspace, run } from '../support/sandbox-live.ts';

const id = 'fa879d6e-bd71-48df-a621-f070c8df45da';
const e2bEnv = { E2B_API_KEY: 'e2b_test_transport_only' };
const sandbox = openSandbox(e2bEnv, { id: WorkspaceId.parse(id), provider: 'e2b', sandboxId: 'sandbox-1' });

const creation = SessionCreation.parse({
  request: { operationId: id },
  template: 'cloud-swe',
  model: { provider: 'anthropic', id: 'configured-model', effort: 'high' },
  sessionId: id,
  workspaceId: id,
  createdAt: new Date().toISOString(),
});

const installation = '0b6f2a8e-3c1d-4e5f-9a7b-8c6d5e4f3a2b';
const provision = async (env: ProviderKeys = e2bEnv) =>
  (await run(provisionWorkspace(env, 'e2b', creation, installation))).sandboxId;
const inspect = () => run(inspectWorkspace(e2bEnv, { provider: 'e2b', sandboxId: 'sandbox-1' }));
const list = () => run(listSandboxes(e2bEnv, 'e2b', installation));

// The SDK keeps the fetch it loaded with, so these replace its entry points. E2B's real statuses are in e2b-live.test.ts.
type Calls = Record<string, (...args: never[]) => Promise<object | void>>;

function connectTo(t: TestContext, files: Calls, commands: Calls = {}) {
  t.mock.method(Sandbox, 'connect', async () => ({ files, commands }));
}

const apiError = (status: number) =>
  Object.assign(new SandboxError(`${status}: secret upstream detail`), { statusCode: status });

test('E2B errors map to file errors and never expose upstream bodies', async (t) => {
  let failure: Error = new FileNotFoundError('path does not exist');

  const fail = async () => {
    throw failure;
  };

  connectTo(t, { read: fail, write: fail });
  const signal = AbortSignal.timeout(5000);

  await assert.rejects(sandbox.readText('/gone', signal), { code: 'not_found' });

  failure = new InvalidArgumentError('path is a directory');
  await assert.rejects(sandbox.readText('/tmp', signal), { code: 'invalid' });

  failure = new NotEnoughSpaceError('not enough disk space available');
  await assert.rejects(sandbox.write('/x', 'text', signal), { code: 'no_space' });

  failure = apiError(500);
  await assert.rejects(
    sandbox.readText('/x', signal),
    (error) => error instanceof FileError && error.code === 'unknown' && !error.message.includes('secret'),
  );
});

test('an E2B sandbox that is gone reads as not_found, which cancellation treats as stopped', async (t) => {
  t.mock.method(Sandbox, 'connect', async () => {
    throw new SandboxNotFoundError('Paused sandbox not found');
  });

  await assert.rejects(sandbox.readText('/x', AbortSignal.timeout(5000)), { code: 'not_found' });
});

test('E2B reads are bounded by size', async (t) => {
  let size = 5_242_881;
  const signal = AbortSignal.timeout(5000);

  connectTo(t, {
    read: async () => new Blob([new Uint8Array(size)]).stream(),
  });

  await assert.rejects(sandbox.readText('/big', signal), { code: 'invalid' });
  await assert.rejects(sandbox.readBytes('/big', signal), { code: 'invalid' });
  assert.equal((await sandbox.readBytes('/big', signal, size)).length, size);

  size = MAX_TRANSFER_BYTES + 1;
  await assert.rejects(sandbox.readBytes('/big', signal, size), { code: 'invalid' }, 'no caller gets past 64 MiB');
});

test('an E2B command is heard to its end on a connection that only its listener closes', async (t) => {
  const start = new AbortController();
  const listening = new AbortController();
  const exit = Promise.withResolvers<void>();
  let connection: AbortSignal | undefined;
  let ends = 0;

  connectTo(
    t,
    {},
    {
      run: async (_command: string, opts: { signal: AbortSignal }) => {
        connection = opts.signal;

        return { wait: () => exit.promise };
      },
    },
  );

  await sandbox.dispatch('true', start.signal, { ended: () => void ends++, signal: listening.signal });
  start.abort();
  assert.equal(connection?.aborted, false, 'the start is over');
  listening.abort();
  assert.equal(connection?.aborted, true);

  assert.equal(ends, 0);
  exit.reject(new Error('a non-zero exit, or a dropped connection'));
  await waitFor(
    () => ends,
    (count) => count === 1,
  );
});

test('a denied E2B overwrite is written in place as root, then handed back to its owner', async (t) => {
  const signal = AbortSignal.timeout(5000);
  const calls: string[] = [];
  const bytes = Uint8Array.from([0, 128, 255]);
  let written: unknown;
  let denied = true;

  connectTo(
    t,
    {
      write: async (_path: string, content: unknown, opts: { user?: string }) => {
        written = content;
        calls.push(`write as ${opts.user ?? 'default'}`);

        if (denied) {
          denied = false;
          throw new SandboxError('500: error opening file: open /tmp/a: permission denied');
        }
      },
      getInfo: async () => ({ owner: 'user', group: 'user' }),
    },
    {
      run: async (command: string, opts: { user?: string }) => {
        calls.push(`${command} as ${opts.user}`);
      },
    },
  );

  await sandbox.write('/tmp/a', bytes, signal);
  assert.ok(written instanceof Blob);
  assert.deepEqual(await written.bytes(), bytes, 'the second write carries the same bytes');
  assert.deepEqual(
    calls,
    ['write as default', 'write as root', "chown -- 'user:user' '/tmp/a' as root"],
    'nothing is removed',
  );

  calls.length = 0;
  await sandbox.write('/tmp/a', 'text', signal);
  assert.deepEqual(calls, ['write as default'], 'a successful write takes one request');
});

test('E2B states map to workspace states', async (t) => {
  let state: string | Error = 'paused';

  t.mock.method(Sandbox, 'getInfo', async () => {
    if (state instanceof Error) throw state;

    return { state };
  });

  assert.equal(await inspect(), 'stopped');

  state = 'running';
  assert.equal(await inspect(), 'running');

  state = 'something-new';
  await assert.rejects(inspect(), { reason: 'invalid_response' });

  state = new SandboxNotFoundError('Sandbox not found');
  assert.equal(await inspect(), 'deleted');

  state = apiError(500);
  await assert.rejects(inspect(), { reason: 'unavailable' });
});

test('an E2B create is refused only when E2B said so, because anything else may have made a sandbox', async (t) => {
  let failure: Error = apiError(404);

  t.mock.method(Sandbox, 'list', () => ({ hasNext: false, nextItems: async () => [] }));

  t.mock.method(Sandbox, 'create', async () => {
    throw failure;
  });

  await assert.rejects(provision(), { reason: 'refused' });

  failure = new AuthenticationError('bad key');
  await assert.rejects(provision(), { reason: 'refused' });

  failure = apiError(500);
  await assert.rejects(provision(), { reason: 'unavailable' });

  failure = new Error('connection dropped');
  await assert.rejects(provision(), { reason: 'unavailable' });

  await assert.rejects(provision({}), {
    reason: 'configuration',
  });
});

/** Our own server, or what is in front of it, with an answer for each call. Returns the calls it got. */
function ownServer(t: TestContext, answer: (call: string) => Response) {
  const calls: string[] = [];

  t.mock.method(globalThis, 'fetch', async (url: URL, { method }: RequestInit) => {
    calls.push(`${method} ${url.pathname.replace('/v1/sandboxes/', '')}`);

    return answer(calls.at(-1) ?? '');
  });

  return calls;
}

const ownEnv = { SANDBOX_HOST_URL: 'https://sandbox-server.test:7070', SANDBOX_HOST_TOKEN: 'test' };
const refuses = (status: number, error: string) => Response.json({ error }, { status });

test('our own server has refused only when it says so itself, because a proxy in front of it knows nothing', async (t) => {
  let answer = refuses(503, 'no_memory');
  ownServer(t, () => answer);
  const make = async () => (await run(provisionWorkspace(ownEnv, 'vm', creation, installation))).sandboxId;

  await assert.rejects(make(), { reason: 'no_memory' });

  for (const [status, error] of [
    [409, 'busy'],
    [507, 'no_disk'],
  ] as const) {
    answer = refuses(status, error);
    await assert.rejects(make(), { reason: 'refused' });
  }

  for (const status of [408, 409, 429, 502, 503, 507]) {
    answer = new Response('from a proxy', { status });
    await assert.rejects(make(), { reason: 'unavailable' }, String(status));
  }

  answer = refuses(500, 'failed');
  await assert.rejects(make(), { reason: 'unavailable' });

  // A chat gives up a sandbox that is gone, with the files in it.
  const look = () => run(inspectWorkspace(ownEnv, { provider: 'vm', sandboxId: id }));

  for (const status of [404, 410]) {
    answer = refuses(status, 'deleted');
    assert.equal(await look(), 'deleted');
    answer = new Response('from a proxy', { status });
    await assert.rejects(look(), { reason: 'unavailable' }, String(status));
    await assert.rejects(make(), { reason: 'unavailable' }, String(status));
  }
});

test('a proxy that knows nothing is not believed right after an unlock either', async (t) => {
  let locked = true;
  const calls = ownServer(t, (call) => {
    if (call === 'POST /v1/unlock') {
      locked = false;

      return Response.json({});
    }

    return locked ? refuses(423, 'locked') : new Response('from a proxy', { status: 404 });
  });

  const env = { ...ownEnv, SANDBOX_HOST_DISK_KEY: 'key' };
  await assert.rejects(run(inspectWorkspace(env, { provider: 'vm', sandboxId: id })), { reason: 'unavailable' });
  assert.deepEqual(calls, [`GET ${id}`, 'POST /v1/unlock', `GET ${id}`]);
});

test('a copy that was refused can be asked for again, and the first failure is the one that is told', async (t) => {
  let answers: Record<string, () => Response> = {};
  const calls = ownServer(t, (call) => answers[call]?.() ?? refuses(500, 'failed'));
  const request = {
    from: 'fa879d6e-bd71-48df-a621-f070c8df45db',
    to: WorkspaceId.parse(id),
    installationId: installation,
    chat: SessionId.parse(id),
  };
  const copy = async () => vm.copy?.(ownEnv, request, AbortSignal.timeout(5000));
  const asked = `POST ${request.from}/copies`;

  answers = { [asked]: () => refuses(503, 'no_memory') };
  await assert.rejects(copy(), { reason: 'no_memory' });
  answers = { [asked]: () => refuses(410, 'deleted') };
  await assert.rejects(copy(), { reason: 'expired' });
  assert.deepEqual(calls, [asked, asked], 'a delete would use up the ID');

  // It may have been made, also when a later look at it is refused. Whoever asked for it deletes it.
  calls.length = 0;
  answers = { [asked]: () => new Response('from a proxy', { status: 504 }) };
  await assert.rejects(copy(), { reason: 'unavailable', status: 504 });
  answers = {
    [asked]: () => Response.json({ state: 'starting' }),
    [`GET ${id}`]: () => refuses(401, 'unauthorized'),
  };
  await assert.rejects(copy(), { reason: 'unavailable', status: 401 });
  assert.deepEqual(calls, [asked, asked, `GET ${id}`]);
});

test('E2B recovery never guesses between sandboxes, or treats a failed lookup as absence', async (t) => {
  let found: { sandboxId: string }[] | Error = [{ sandboxId: 'sandbox-1' }];
  let hasNext = false;
  let creates = 0;

  t.mock.method(Sandbox, 'list', () => ({
    hasNext,
    nextItems: async () => {
      if (found instanceof Error) throw found;

      return found;
    },
  }));

  t.mock.method(Sandbox, 'create', async () => {
    creates++;

    return { sandboxId: 'sandbox-new' };
  });

  assert.equal(await provision(), 'sandbox-1');

  found = [{ sandboxId: 'sandbox-1' }, { sandboxId: 'sandbox-2' }];
  await assert.rejects(provision(), { reason: 'uncertain' });

  found = [{ sandboxId: 'sandbox-1' }];
  hasNext = true;
  await assert.rejects(provision(), { reason: 'uncertain' });

  found = apiError(500);
  await assert.rejects(provision(), { reason: 'unavailable' });
  assert.equal(creates, 0, 'nothing was created while the lookup was unsure');

  found = [];
  hasNext = false;
  assert.equal(await provision(), 'sandbox-new');
  assert.equal(creates, 1);
});

test('E2B sandboxes carry the ID of their installation, which lists only its own, from every page, or nothing', async (t) => {
  let metadata: Record<string, string> | undefined;

  t.mock.method(Sandbox, 'list', () => ({ hasNext: false, nextItems: async () => [] }));

  t.mock.method(Sandbox, 'create', async (_template: string, opts: { metadata: Record<string, string> }) => {
    metadata = opts.metadata;

    return { sandboxId: 'sandbox-new' };
  });

  await provision();
  assert.deepEqual(metadata, { cloudSweWorkspace: id, cloudSweInstallation: installation });

  const startedAt = new Date('2026-11-01T00:00:00Z');

  const listed = (sandboxId: string, stamp: Record<string, string>, at = startedAt) => ({
    sandboxId,
    metadata: stamp,
    startedAt: at,
  });

  // The provider's filter is not trusted: another installation's, an unstamped and an undatable sandbox are dropped too.
  let pages: (ReturnType<typeof listed>[] | Error)[] = [];
  let query: unknown;

  t.mock.method(Sandbox, 'list', (opts: { query: unknown }) => {
    query = opts.query;
    const remaining = [...pages];

    return {
      get hasNext() {
        return remaining.length > 0;
      },
      nextItems: async () => {
        const page = remaining.shift() ?? [];

        if (page instanceof Error) throw page;

        return page;
      },
    };
  });

  pages = [
    [
      listed('own-1', { cloudSweInstallation: installation }),
      listed('foreign', { cloudSweInstallation: crypto.randomUUID() }),
    ],
    [
      listed('unstamped', { cloudSweWorkspace: id }),
      listed('undated', { cloudSweInstallation: installation }, new Date('not a date')),
      listed('own-2', { cloudSweInstallation: installation }),
    ],
  ];
  assert.deepEqual(
    (await list()).map(({ sandboxId }) => sandboxId),
    ['own-1', 'own-2'],
  );
  assert.deepEqual(query, { metadata: { cloudSweInstallation: installation } });
  assert.equal((await list())[0]?.startedAt, startedAt.getTime());

  pages = [[listed('own-1', { cloudSweInstallation: installation })], apiError(500)];
  await assert.rejects(list(), { reason: 'unavailable' }, 'a failed page fails the list');
});
