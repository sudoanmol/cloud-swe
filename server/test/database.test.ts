/**
 * Path: server/test/database.test.ts
 * Used by: bun run test.
 * Purpose: The main database keeps its rows across a restart, writes all of a change or none of it, and opens a sealed value only as what it was sealed as. Pi keeps a conversation in SQLite on Bun, and finishes a run the last process left.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

import { StateDb } from '../src/db/state.ts';
import { Vault } from '../src/db/vault.ts';
import { readEnv } from '../src/env.ts';

const KEY = 'ab'.repeat(32);

async function withFolder(run: (folder: string) => Promise<void> | void) {
  const folder = await mkdtemp(join(tmpdir(), 'cloud-swe-db-'));

  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('a sealed value opens only under its own name and key, unchanged', () => {
  const vault = new Vault(KEY);
  const sealed = vault.seal('model:openai', 'sk-… key');
  assert.equal(vault.open('model:openai', sealed), 'sk-… key');
  assert.notDeepEqual(vault.seal('model:openai', 'sk-… key'), sealed, 'the same text never seals the same way');
  assert.equal(Buffer.from(sealed).includes('key'), false);

  assert.throws(() => vault.open('model:google', sealed));
  assert.throws(() => new Vault('cd'.repeat(32)).open('model:openai', sealed));
  assert.throws(() => vault.open('model:openai', sealed.with(-1, (sealed.at(-1) ?? 0) ^ 1)));
  assert.throws(() => vault.open('model:openai', sealed.subarray(0, 20)));
  assert.throws(() => new Vault('short'), /MASTER_KEY/);
});

test('the database keeps its rows when reopened, undoes a failed change, and refuses a newer one', () =>
  withFolder((folder) => {
    const path = join(folder, 'state.db');
    const add = (db: StateDb, id: string) => db.sql.query("INSERT INTO sessions (id, record) VALUES (?, '{}')").run(id);
    const ids = (db: StateDb) => db.sql.query<{ id: string }, []>('SELECT id FROM sessions').all();
    let db = new StateDb(path, KEY);
    db.transaction(() => add(db, 'kept'));
    assert.throws(
      () =>
        db.transaction(() => {
          add(db, 'undone');
          throw new Error('stop');
        }),
      /stop/,
    );
    db.close();

    db = new StateDb(path, KEY);
    assert.deepEqual(ids(db), [{ id: 'kept' }]);
    db.sql.run('PRAGMA user_version = 1000');
    db.close();
    assert.throws(() => new StateDb(path, KEY), /newer server/);
  }));

test('a missing or malformed setting stops the server by name, without its value', () => {
  assert.throws(
    () => readEnv({ DATA_DIR: '/data', MASTER_KEY: 'not-a-key', APP_URL: ' ' }),
    (error: Error) =>
      /MASTER_KEY/.test(error.message) &&
      /APP_URL/.test(error.message) &&
      !error.message.includes('DATA_DIR') &&
      !error.message.includes('not-a-key'),
  );
});

test('Pi answers over SQLite on Bun, and a reopened database finishes the run the last process left', () =>
  withFolder(async (folder) => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();

    const open = async () =>
      Harness.open(
        await openNodeSqliteStorage(join(folder, 'session.db'), { prefix: 'pi_' }),
        { models, registry: createRegistry() },
        BG,
      );

    const agent = { model: { provider: model.provider, modelId: model.id } };
    let pi = await open();
    let asked = () => {};
    const called = new Promise<void>((resolve) => (asked = resolve));

    faux.setResponses([
      fauxAssistantMessage('first answer'),
      // The model never answers this process: closing it ends the request.
      (_context, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('closed')), { once: true });
          asked();
        }),
    ]);

    const root = await pi.root(BG, { agent });
    const first = await root.submit({ type: 'input', content: 'one', requestId: 'one' }, BG);
    assert.equal((await first.wait(BG)).status, 'done');
    await root.submit({ type: 'input', content: 'two', requestId: 'two' }, BG);
    await called;
    await pi.close(BG);

    faux.setResponses([fauxAssistantMessage('second answer')]);
    pi = await open();

    try {
      const reopened = await pi.root(BG);
      pi.resume();
      const again = await reopened.submit({ type: 'input', content: 'two', requestId: 'two' }, BG);
      assert.equal((await again.wait(BG)).status, 'done');
      const page = await reopened.commit((tx) => tx.scanEntries({ conversationId: reopened.id }, 100), BG);
      const text = JSON.stringify(page.items.map((entry) => entry.model));

      for (const said of ['one', 'first answer', 'two', 'second answer']) {
        assert.equal(text.split(`"${said}"`).length - 1, 1, `${said} is in the transcript once`);
      }
    } finally {
      await pi.close(BG);
    }
  }));
