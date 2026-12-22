/**
 * Path: server/test/killed-server.test.ts
 * Used by: bun run test.
 * Purpose: A server killed outright around a command's dispatch never runs the command twice, and its run ends after the next start.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CreateSessionResponse, Session, Snapshot } from '@cloud-swe/protocol';

import { StateDb } from '../src/db/state.ts';
import { callApi, model, runEnded, waitFor } from './rig.ts';
import { sandboxFile, sandboxLedger } from './sandbox-reader.ts';
import { settings, signIn } from './server.ts';

// Slow enough to be going on when the server comes back.
const COMMAND = 'printf x >> runs.txt; sleep 1; printf ran-; cat runs.txt';

/** A server in a process of its own, and the address it prints once it listens. */
async function serve(dataDir: string, killAt = '') {
  const child = Bun.spawn([process.execPath, join(import.meta.dirname, 'killed-server.ts')], {
    env: { ...process.env, COMMAND, DATA_DIR: dataDir, KILL_AT: killAt, MASTER_KEY: settings.MASTER_KEY },
    stdout: 'pipe',
    stderr: 'inherit',
  });

  const { value } = await child.stdout.getReader().read();

  return { child, base: new TextDecoder().decode(value).split('\n')[0] ?? '' };
}

for (const { killAt, runs, output } of [
  { killAt: 'before', runs: undefined, output: /stopped reporting/ },
  { killAt: 'after', runs: 'x', output: /ran-x/ },
])
  test(`a server killed ${killAt} the sandbox gets a command never sends it again`, { timeout: 60_000 }, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-killed-'));
    const sandboxes = sandboxLedger();
    const db = new StateDb(join(dataDir, 'state.db'), settings.MASTER_KEY);
    signIn({ db });
    db.close();
    let running = await serve(dataDir, killAt);

    try {
      const created = await callApi(running.base, '/v1/sessions', 'POST', {
        operationId: crypto.randomUUID(),
        template: 'base',
        model,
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
      const snapshot = Snapshot.parse(await (await callApi(running.base, `${path}/conversations/1/snapshot`)).json());
      assert.match(JSON.stringify(snapshot.history.entries), output);
    } finally {
      running.child.kill('SIGKILL');
      await running.child.exited;
      await sandboxes.deleteAll();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
