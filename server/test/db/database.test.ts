import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import { MIGRATIONS } from '../../src/db/migrations.ts';
import { StateDb } from '../../src/db/state.ts';
import { Vault } from '../../src/db/vault.ts';
import { readEnv } from '../../src/env.ts';
import { heldProvisioning, listWorkspaces } from '../../src/sandboxes/store.ts';
import { Services } from '../../src/services.ts';
import { fakeSession, storedSession } from '../support/fakes.ts';
import { settings } from '../support/server.ts';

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
    const kept = fakeSession();
    const ids = (db: StateDb) => db.sql.query<{ id: string }, []>('SELECT id FROM sessions').all();

    let db = new StateDb(path, KEY);
    // 2 is FULL: a commit outlives a power cut, not only a crash of the process.
    assert.deepEqual(db.sql.query('PRAGMA synchronous').get(), { synchronous: 2 });
    storedSession(kept, db);

    assert.throws(
      () =>
        db.transaction(() => {
          storedSession(fakeSession(), db);
          throw new Error('stop');
        }),
      /stop/,
    );

    db.close();

    db = new StateDb(path, KEY);
    assert.deepEqual(ids(db), [{ id: kept.id }]);
    db.sql.run('PRAGMA user_version = 1000');
    db.close();
    assert.throws(() => new StateDb(path, KEY), /newer server/);
  }));

test('a database of an earlier layout is refused and left as it is, however little it lacks', () =>
  withFolder((folder) => {
    const path = join(folder, 'state.db');
    const db = new StateDb(path, KEY);
    storedSession(fakeSession(), db);
    db.sql.run('DROP TABLE handed_over');
    db.close();
    assert.throws(() => new StateDb(path, KEY), /older server/);

    const old = new Database(path);
    assert.equal(old.query('SELECT id FROM sessions').all().length, 1);
    old.close();
  }));

test('a sandbox that was still to be deleted before the update is deleted after it', () =>
  withFolder((folder) => {
    const path = join(folder, 'state.db');
    const old = new Database(path);
    old.run(MIGRATIONS[0] ?? '');
    old.run('PRAGMA user_version = 1');

    const [pending, gone] = [true, undefined].map((deletePending) => {
      const id = crypto.randomUUID();
      const made = { id, sessionId: crypto.randomUUID(), provider: 'e2b', sandboxId: 'box', state: 'deleted' };
      const record = JSON.stringify({ ...made, lastActiveAt: new Date(0).toISOString(), deletePending });
      old.query('INSERT INTO workspaces (id, record) VALUES (?, ?)').run(id, record);

      return id;
    });

    old.run('INSERT INTO provisioning (workspace_id, since) VALUES (?, ?)', ['asked', Date.now()]);
    old.close();

    const db = new StateDb(path, KEY);
    const states = Object.fromEntries(listWorkspaces(db).map(({ id, state }) => [id, state]));
    assert.deepEqual(states, { [pending ?? '']: 'deleting', [gone ?? '']: 'deleted' });
    assert.equal(heldProvisioning(db, 'asked'), 'e2b');
    db.close();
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

  const good = { ...settings, DATA_DIR: '/data' };
  assert.equal(readEnv(good).MAX_SANDBOXES, 4);
  assert.equal(readEnv(good).SSE_HEARTBEAT_MS, 15_000);
  assert.equal(readEnv({ ...good, APP_URL: 'http://localhost:8787/' }).APP_URL, 'http://localhost:8787');

  for (const [name, value] of Object.entries({
    APP_URL: 'http://cloud-swe.test',
    GITHUB_APP_PRIVATE_KEY: 'not a PEM',
    WORKSPACE_TEMPLATES: ',',
    MODEL_ID: 'gpt-1',
    MAX_SANDBOXES: 'four',
    ARCHIVE_RETENTION_DAYS: '-1',
    SSE_HEARTBEAT_MS: '0',
  }))
    assert.throws(() => readEnv({ ...good, [name]: value }), { message: `Missing or malformed settings: ${name}` });
});

test('a server without its main database never starts an empty one beside images of chats', () =>
  withFolder(async (folder) => {
    const env = readEnv({ ...settings, DATA_DIR: folder });
    const images = join(folder, 'attachments', crypto.randomUUID());
    // An empty folder is a first start, or one whose last chat is gone.
    await new Services(env).close();
    await rm(join(folder, 'state.db'));
    await mkdir(images, { recursive: true });
    assert.throws(() => new Services(env), /state\.db is missing/);
    assert.deepEqual(await readdir(join(folder, 'attachments')), [basename(images)]);
  }));
