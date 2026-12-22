/**
 * Path: server/test/workspace-backends.test.ts
 * Used by: bun run test.
 * Purpose: Docker response schemas, and how E2B responses map to tool and lifecycle results.
 */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { SessionCreation, WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { FileError } from '@earendil-works/pi-durable/env';
import {
  AuthenticationError,
  FileNotFoundError,
  InvalidArgumentError,
  Sandbox,
  SandboxError,
  SandboxNotFoundError,
} from 'e2b';
import { Effect } from 'effect';

import { readRemoteFile, writeRemoteFile } from '../src/sandbox/remote.ts';
import {
  inspectWorkspace,
  listSandboxes,
  provisionWorkspace,
  recoverOrProvisionWorkspace,
} from '../src/workspaces/index.ts';

const id = 'fa879d6e-bd71-48df-a621-f070c8df45da';

const e2bEnv = { E2B_API_KEY: 'e2b_test_transport_only', WORKSPACE_BACKEND: 'e2b' } as const;

const e2bWorkspace = WorkspaceRecord.parse({
  id: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  provider: 'e2b',
  sandboxId: 'sandbox-1',
});

const creation = SessionCreation.parse({
  request: { operationId: id },
  template: 'cloud-swe',
  model: { provider: 'anthropic', id: 'configured-model', effort: 'high' },
  sessionId: id,
  workspaceId: id,
  createdAt: new Date().toISOString(),
});

const installation = '0b6f2a8e-3c1d-4e5f-9a7b-8c6d5e4f3a2b';

const run = <Value, Failure>(effect: Effect.Effect<Value, Failure>) => Effect.runPromise(effect);

// The SDK keeps the fetch it loaded with, so these replace its entry points. E2B's real statuses are in e2b-live.test.ts.
type Calls = Record<string, (...args: never[]) => Promise<object | void>>;

function connectTo(t: TestContext, files: Calls, commands: Calls = {}) {
  t.mock.method(Sandbox, 'connect', async () => ({ files, commands }));
}

const apiError = (status: number) =>
  Object.assign(new SandboxError(`${status}: secret upstream detail`), { statusCode: status });

test('E2B errors map to file errors and never expose upstream bodies', async (t) => {
  let failure: Error = new FileNotFoundError('path does not exist');

  connectTo(t, {
    read: async () => {
      throw failure;
    },
  });
  const signal = AbortSignal.timeout(5000);

  await assert.rejects(readRemoteFile(e2bEnv, e2bWorkspace, '/gone', signal), { code: 'not_found' });

  failure = new InvalidArgumentError('path is a directory');
  await assert.rejects(readRemoteFile(e2bEnv, e2bWorkspace, '/tmp', signal), { code: 'invalid' });

  failure = apiError(500);
  await assert.rejects(
    readRemoteFile(e2bEnv, e2bWorkspace, '/x', signal),
    (error) => error instanceof FileError && error.code === 'unknown' && !error.message.includes('secret'),
  );
});

test('an E2B sandbox that is gone reads as not_found, which cancellation treats as stopped', async (t) => {
  t.mock.method(Sandbox, 'connect', async () => {
    throw new SandboxNotFoundError('Paused sandbox not found');
  });

  await assert.rejects(readRemoteFile(e2bEnv, e2bWorkspace, '/x', AbortSignal.timeout(5000)), { code: 'not_found' });
});

test('E2B reads are bounded by size', async (t) => {
  connectTo(t, {
    read: async () => new Blob([new Uint8Array(5_242_881)]).stream(),
  });

  await assert.rejects(readRemoteFile(e2bEnv, e2bWorkspace, '/big', AbortSignal.timeout(5000)), { code: 'unknown' });
});

test('a denied E2B overwrite is written in place as root, then handed back to its owner', async (t) => {
  const signal = AbortSignal.timeout(5000);
  const calls: string[] = [];
  let denied = true;

  connectTo(
    t,
    {
      write: async (_path: string, _content: string, opts: { user?: string }) => {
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

  await writeRemoteFile(e2bEnv, e2bWorkspace, '/tmp/a', 'text', signal);
  assert.deepEqual(
    calls,
    ['write as default', 'write as root', "chown -- 'user:user' '/tmp/a' as root"],
    'nothing is removed',
  );

  calls.length = 0;
  await writeRemoteFile(e2bEnv, e2bWorkspace, '/tmp/a', 'text', signal);
  assert.deepEqual(calls, ['write as default'], 'a successful write takes one request');
});

test('E2B states map to workspace states', async (t) => {
  let state: string | Error = 'paused';

  t.mock.method(Sandbox, 'getInfo', async () => {
    if (state instanceof Error) throw state;

    return { state };
  });

  assert.equal(await run(inspectWorkspace(e2bEnv, 'sandbox-1')), 'stopped');

  state = 'running';
  assert.equal(await run(inspectWorkspace(e2bEnv, 'sandbox-1')), 'running');

  state = 'something-new';
  await assert.rejects(run(inspectWorkspace(e2bEnv, 'sandbox-1')), { reason: 'invalid_response' });

  state = new SandboxNotFoundError('Sandbox not found');
  assert.equal(await run(inspectWorkspace(e2bEnv, 'sandbox-1')), 'deleted');

  state = apiError(500);
  await assert.rejects(run(inspectWorkspace(e2bEnv, 'sandbox-1')), { reason: 'unavailable' });
});

test('an E2B create is refused only when E2B said so, because anything else may have made a sandbox', async (t) => {
  let failure: Error = apiError(404);

  t.mock.method(Sandbox, 'create', async () => {
    throw failure;
  });

  await assert.rejects(run(provisionWorkspace(e2bEnv, creation, installation)), { reason: 'refused' });

  failure = new AuthenticationError('bad key');
  await assert.rejects(run(provisionWorkspace(e2bEnv, creation, installation)), { reason: 'refused' });

  failure = apiError(500);
  await assert.rejects(run(provisionWorkspace(e2bEnv, creation, installation)), { reason: 'unavailable' });

  failure = new Error('connection dropped');
  await assert.rejects(run(provisionWorkspace(e2bEnv, creation, installation)), { reason: 'unavailable' });

  await assert.rejects(run(provisionWorkspace({ WORKSPACE_BACKEND: 'e2b' }, creation, installation)), {
    reason: 'configuration',
  });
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

  assert.equal(await run(recoverOrProvisionWorkspace(e2bEnv, creation, installation)), 'sandbox-1');

  found = [{ sandboxId: 'sandbox-1' }, { sandboxId: 'sandbox-2' }];
  await assert.rejects(run(recoverOrProvisionWorkspace(e2bEnv, creation, installation)), { reason: 'uncertain' });

  found = [{ sandboxId: 'sandbox-1' }];
  hasNext = true;
  await assert.rejects(run(recoverOrProvisionWorkspace(e2bEnv, creation, installation)), { reason: 'uncertain' });

  found = apiError(500);
  await assert.rejects(run(recoverOrProvisionWorkspace(e2bEnv, creation, installation)), { reason: 'unavailable' });
  assert.equal(creates, 0, 'nothing was created while the lookup was unsure');

  found = [];
  hasNext = false;
  assert.equal(await run(recoverOrProvisionWorkspace(e2bEnv, creation, installation)), 'sandbox-new');
  assert.equal(creates, 1);
});

test('E2B sandboxes carry the ID of their installation, which lists only its own, from every page, or nothing', async (t) => {
  let metadata: Record<string, string> | undefined;

  t.mock.method(Sandbox, 'create', async (_template: string, opts: { metadata: Record<string, string> }) => {
    metadata = opts.metadata;

    return { sandboxId: 'sandbox-new' };
  });

  await run(provisionWorkspace(e2bEnv, creation, installation));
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
    (await run(listSandboxes(e2bEnv, installation))).map(({ sandboxId }) => sandboxId),
    ['own-1', 'own-2'],
  );
  assert.deepEqual(query, { metadata: { cloudSweInstallation: installation } });
  assert.equal((await run(listSandboxes(e2bEnv, installation)))[0]?.startedAt, startedAt.getTime());

  pages = [[listed('own-1', { cloudSweInstallation: installation })], apiError(500)];
  await assert.rejects(
    run(listSandboxes(e2bEnv, installation)),
    { reason: 'unavailable' },
    'a failed page fails the list',
  );
});
