import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

import { CommandIdentity, commandPrefix, ShellProgress, supervisorCommand } from '../../src/commands/supervisor.ts';
import { WorkspaceError } from '../../src/sandboxes/errors.ts';
import {
  createWorkspace,
  deleteWorkspace,
  findWorkspace,
  inspectWorkspace,
  listSandboxes,
  type Sandbox,
} from '../../src/sandboxes/index.ts';
import { MAX_FILE_BYTES, type ProviderKeys } from '../../src/sandboxes/provider.ts';
import type { SessionCreation, WorkspaceProvider } from '../../src/sandboxes/store.ts';
import { waitFor } from './rig.ts';

const signal = () => AbortSignal.timeout(20_000);

type Made = Parameters<typeof deleteWorkspace>[1];

/** A provider call's answer; a `WorkspaceError` it returned is thrown. */
export async function run<Value>(call: Promise<Value | WorkspaceError>): Promise<Value> {
  const answer = await call;

  if (answer instanceof WorkspaceError) throw answer;

  return answer;
}

/** The creation's sandbox: the one an earlier try made, or a new one. */
export async function provisionWorkspace(
  env: ProviderKeys,
  at: WorkspaceProvider,
  creation: SessionCreation,
  installationId: string,
): Promise<{ sandboxId: string } | WorkspaceError> {
  const stamp = { installationId, once: creation.workspaceId };
  const made = (await findWorkspace(env, at, creation)) ?? (await createWorkspace(env, at, creation, stamp));

  return made instanceof WorkspaceError ? made : { sandboxId: made };
}

/** A session deletion's view of a paused sandbox: deleting it succeeds, and it is gone afterwards. */
export async function checkDeletePaused(env: ProviderKeys, made: Made): Promise<void> {
  assert.equal(await run(inspectWorkspace(env, made)), 'stopped');
  await run(deleteWorkspace(env, made));
  assert.equal(await run(inspectWorkspace(env, made)), 'deleted');
}

/** And of one already gone: deleting it again still succeeds, so a retried deletion step can finish. */
export async function checkDeleteGone(env: ProviderKeys, made: Made): Promise<void> {
  assert.equal(await run(inspectWorkspace(env, made)), 'deleted');
  await run(deleteWorkspace(env, made));
  assert.equal(await run(inspectWorkspace(env, made)), 'deleted');
}

/**
 * The orphan sweep's view of a provider: an installation's listing holds the sandbox stamped with its ID, with its real start
 * time, and another installation's listing doesn't. Only lists; it never deletes.
 */
export async function checkSandboxListing(
  env: ProviderKeys,
  provider: WorkspaceProvider,
  installationId: string,
  sandboxId: string,
): Promise<void> {
  const list = (installation: string) => run(listSandboxes(env, provider, installation));
  let listed = await list(installationId);

  // E2B's list takes up to about half a second to show a new sandbox.
  for (let attempt = 0; listed.length === 0 && attempt < 40; attempt++) {
    await setTimeout(250);
    listed = await list(installationId);
  }

  assert.deepEqual(
    listed.map((sandbox) => sandbox.sandboxId),
    [sandboxId],
  );
  assert.ok(Math.abs(Date.now() - (listed[0]?.startedAt ?? 0)) < 600_000, 'the listing carries the start time');
  assert.deepEqual(await list(crypto.randomUUID()), [], 'another installation sees none of these sandboxes');
}

export async function commandExited(sandbox: Sandbox, identity: ReturnType<typeof CommandIdentity.parse>) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const json = await sandbox.readText(commandPrefix(sandbox, identity) + '.json', signal());
      const progress = ShellProgress.parse(JSON.parse(json));

      if (progress.kind === 'exited') return progress;
    } catch {
      // The supervisor has not written its first record yet.
    }

    await setTimeout(1000);
  }

  throw new Error('Command did not exit');
}

export const newCommand = (sandbox: Sandbox) =>
  CommandIdentity.parse({ workspaceId: sandbox.id, operationId: crypto.randomUUID() });

/** The end of a command is heard, and a listener closed early leaves its command running to the end. */
async function checkEndListener(sandbox: Sandbox, home: string): Promise<void> {
  for (const closed of [false, true]) {
    const identity = newCommand(sandbox);
    const gate = `${home}/live/go-${identity.operationId}`;
    const start = new AbortController();
    const listening = new AbortController();
    let ends = 0;

    await sandbox.dispatch(
      supervisorCommand(sandbox, identity, {
        command: `until [ -e '${gate}' ]; do sleep 0.1; done; printf on`,
        timeoutSeconds: 60,
        cwd: home,
      }),
      start.signal,
      { ended: () => void ends++, signal: listening.signal },
    );

    // The start is over, so its signal no longer reaches the connection.
    start.abort();
    await sandbox.info('.', signal());
    assert.equal(ends, 0, 'the command still waits, and the connection is open');

    if (closed) {
      listening.abort();
      await waitFor(
        () => ends,
        (count) => count === 1,
      );
    }

    await sandbox.write(gate, '', signal());
    await waitFor(
      () => ends,
      (count) => count === 1,
    );
    const done = await commandExited(sandbox, identity);
    assert.equal(done.kind === 'exited' && done.exitCode, 0);
    assert.equal(done.output, 'on');
    assert.equal(ends, 1, 'the end is heard once');
  }
}

/**
 * Files, error mapping, one command to completion, one cancelled and two listened to, on a sandbox that's already
 * running.
 */
export async function checkSandboxAdapter(sandbox: Sandbox): Promise<void> {
  const home = await sandbox.info('.', signal());
  assert.ok(home.path.startsWith('/'), 'file info reports an absolute path');
  assert.equal(home.kind, 'directory');

  // The app's file and changes reads find the workspace as the directory a platform command starts in, in bash, with
  // GNU tools.
  const shell = await sandbox.exec(
    'pwd -P; printf \'a\\0\' | head -z -n 1 | base64 -w 0; true | false; echo " ${PIPESTATUS[1]}"',
    10_000,
  );

  assert.equal(shell.stdout, `${home.path}\nYQA= 1\n`);

  const path = home.path + '/live/nested/hello.txt';
  await sandbox.write(path, 'hello\n', signal());
  assert.equal(await sandbox.readText(path, signal()), 'hello\n');
  assert.equal(Buffer.from(await sandbox.readBytes(path, signal())).toString(), 'hello\n');
  assert.equal((await sandbox.info(path, signal())).kind, 'file');
  assert.equal((await sandbox.info(path, signal())).size, 6);

  // Every byte value, as a view into a larger buffer, whose other bytes must stay out.
  const binary = Uint8Array.from({ length: 258 }, (_, index) => index - 1).subarray(1, 257);
  await sandbox.write(path, binary, signal());
  assert.deepEqual(Buffer.from(await sandbox.readBytes(path, signal())), Buffer.from(binary));

  // Only a caller that asks may move more than the usual limit.
  const large = new Uint8Array(MAX_FILE_BYTES + 1).fill(255);
  await assert.rejects(sandbox.write(path, large, signal()), { code: 'invalid' });
  await sandbox.write(path, large, signal(), large.length);
  await assert.rejects(sandbox.readBytes(path, signal()), { code: 'invalid' });
  assert.ok(Buffer.from(await sandbox.readBytes(path, signal(), large.length)).equals(large));

  await sandbox.mkdir(home.path + '/live/made', signal());
  assert.equal((await sandbox.info(home.path + '/live/made', signal())).kind, 'directory');

  await assert.rejects(sandbox.readText(home.path + '/live/missing.txt', signal()), {
    code: 'not_found',
  });
  await assert.rejects(sandbox.info(home.path + '/live/missing.txt', signal()), {
    code: 'not_found',
  });
  await assert.rejects(sandbox.readText(home.path, signal()), { code: 'invalid' });

  // The model names any path, also in a folder that isn't there yet.
  const elsewhere = `/tmp/live-${crypto.randomUUID()}/new/a.txt`;
  await sandbox.write(elsewhere, 'elsewhere', signal());
  assert.equal(await sandbox.readText(elsewhere, signal()), 'elsewhere');

  // Cancel markers and agents write under /tmp, and a retry writes the same path again.
  const shared = `/tmp/live-${crypto.randomUUID()}`;
  await sandbox.write(shared, 'first', signal());
  await sandbox.write(shared, 'second', signal());
  assert.equal(await sandbox.readText(shared, signal()), 'second');

  const identity = newCommand(sandbox);

  await sandbox.dispatch(
    supervisorCommand(sandbox, identity, { command: 'printf live; exit 3', timeoutSeconds: 60, cwd: home.path }),
    signal(),
  );
  const done = await commandExited(sandbox, identity);
  assert.equal(done.kind === 'exited' && done.exitCode, 3);
  assert.equal(done.output, 'live');

  const slow = newCommand(sandbox);

  await sandbox.dispatch(
    supervisorCommand(sandbox, slow, { command: 'sleep 300', timeoutSeconds: 600, cwd: home.path }),
    signal(),
  );
  await sandbox.write(commandPrefix(sandbox, slow) + '.cancel', '', signal());
  const cancelled = await commandExited(sandbox, slow);
  assert.equal(cancelled.kind === 'exited' && cancelled.termination, 'cancelled');

  await checkEndListener(sandbox, home.path);
}
