import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';

import { StateDb } from '../src/db/state.ts';
import { conversationTopic, readSnapshot } from './support/live-client.ts';
import { callApi, headers, model, runEnded, waitFor } from './support/rig.ts';
import { sandboxFile, sandboxLedger } from './support/sandbox-reader.ts';
import { settings, signIn } from './support/server.ts';

// Slow enough to be going on when the server comes back.
const COMMAND = 'printf x >> runs.txt; sleep 1; printf ran-; cat runs.txt';

/** A server in a process of its own, and the address it prints once it listens. */
async function serve(dataDir: string, killAt = '') {
  const child = Bun.spawn([process.execPath, join(import.meta.dirname, 'support/killed-server.ts')], {
    env: { ...process.env, COMMAND, DATA_DIR: dataDir, KILL_AT: killAt, MASTER_KEY: settings.MASTER_KEY },
    stdout: 'pipe',
    stderr: 'inherit',
  });

  const { value } = await child.stdout.getReader().read();

  return { child, base: new TextDecoder().decode(value).split('\n')[0] ?? '' };
}

for (const { killAt, title, repo, runs, output } of [
  {
    killAt: 'before',
    title: 'before the sandbox gets a command never sends it again',
    runs: undefined,
    output: /start couldn't be confirmed/,
  },
  { killAt: 'after', title: 'after the sandbox gets a command never sends it again', runs: 'x', output: /ran-x/ },
  {
    killAt: 'making',
    title: 'while a sandbox is being made goes on with it by itself, and the waiting command runs once',
    runs: 'x',
    output: /ran-x/,
  },
  {
    killAt: 'set-up',
    title: 'before the first clone in a new sandbox starts it, and the waiting command runs once',
    repo: { url: 'https://github.com/octo/hello' },
    runs: 'x',
    output: /ran-x/,
  },
])
  test(`a server killed ${title}`, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-killed-'));
    await using sandboxes = sandboxLedger();
    const db = new StateDb(join(dataDir, 'state.db'), settings.MASTER_KEY);
    signIn({ db });
    db.close();
    let running = await serve(dataDir, killAt);

    try {
      const created = await callApi(running.base, '/v1/sessions', 'POST', {
        operationId: crypto.randomUUID(),
        model,
        ...(repo && { repo }),
      });

      assert.equal(created.status, 201, await created.clone().text());
      const { id, workspace } = CreateSessionResponse.parse(await created.json()).session;
      sandboxes.add(workspace.id);
      const path = `/v1/sessions/${id}`;
      const message = { operationId: crypto.randomUUID(), text: 'Run it' };
      assert.equal((await callApi(running.base, `${path}/conversations/1/messages`, 'POST', message)).status, 202);
      await running.child.exited;
      assert.equal(running.child.signalCode, 'SIGKILL');

      running = await serve(dataDir);

      const settled = await waitFor(
        async () => Session.parse(await (await callApi(running.base, path)).json()),
        runEnded,
      );

      assert.equal(settled.run.kind, 'completed');
      assert.equal(await sandboxFile(workspace.id, 'runs.txt'), runs);
      if (repo) assert.equal(await readFile(join(dataDir, 'clones.txt'), 'utf8'), 'x');
      const snapshot = await readSnapshot(running.base, headers, conversationTopic(id, '1'));
      const entries = JSON.stringify(snapshot.history.entries);
      assert.match(entries, output);
      // Said of a call that was given up on. The read runs again instead.
      assert.doesNotMatch(entries, /was interrupted/);
    } finally {
      running.child.kill('SIGKILL');
      await running.child.exited;
      await rm(dataDir, { recursive: true, force: true });
    }
  });
