import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import { Attachments } from '../../src/attachments/attachments.ts';
import { MIGRATIONS } from '../../src/db/migrations.ts';
import { StateDb } from '../../src/db/state.ts';
import { Vault } from '../../src/db/vault.ts';
import { readEnv } from '../../src/env.ts';
import { Inputs } from '../../src/harness/inputs.ts';
import { SessionStore } from '../../src/harness/session-store.ts';
import { Transcript } from '../../src/harness/store.ts';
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

test('a chat that was archived before the change of name is settled since then, and any other is not', () =>
  withFolder((folder) => {
    const path = join(folder, 'state.db');
    const [archived, open] = [fakeSession(), fakeSession()];
    const at = '2026-12-01T10:00:00.000Z';
    const old = new Database(path);

    for (const [index, change] of MIGRATIONS.slice(0, 2).entries()) {
      old.run(change);
      old.run(`PRAGMA user_version = ${index + 1}`);
    }

    for (const [{ settledAt: _, ...session }, archivedAt] of [
      [archived, at],
      [open, null],
    ] as const)
      old
        .query("INSERT INTO sessions (id, record, repos, activity, usage_json) VALUES (?, ?, '{}', ?, '{}')")
        .run(session.id, JSON.stringify({ ...session, archivedAt }), JSON.stringify({ updatedAt: at }));
    old.close();

    const db = new StateDb(path, KEY);
    assert.deepEqual(new SessionStore(db, archived.id).session(), { ...archived, settledAt: at });
    assert.deepEqual(new SessionStore(db, open.id).session(), open);
    assert.deepEqual(db.sql.query('SELECT id FROM sessions WHERE settled_at IS NOT NULL').all(), [{ id: archived.id }]);
    db.close();
  }));

test('images of messages from before files had names get one, and an upload no message named goes', () =>
  withFolder((folder) => {
    const path = join(folder, 'state.db');
    const session = fakeSession();
    const id = () => crypto.randomUUID();
    const [one, two, tool, unsent] = [id(), id(), id(), id()];
    const old = new Database(path);

    for (const [index, change] of MIGRATIONS.slice(0, 3).entries()) {
      old.run(change);
      old.run(`PRAGMA user_version = ${index + 1}`);
    }

    const sha256 = 'a'.repeat(64);
    const model = { mediaType: 'image/jpeg', bytes: 10, sha256 };
    old
      .query("INSERT INTO sessions (id, record, repos, activity, usage_json) VALUES (?, ?, '{}', ?, '{}')")
      .run(session.id, JSON.stringify(session), JSON.stringify({ updatedAt: session.createdAt }));
    old
      .query(
        "INSERT INTO conversations (id, session_id, provider, model_id, effort, created_at) VALUES (1, ?, 'anthropic', 'm', 'low', '')",
      )
      .run(session.id);
    const file = old.query('INSERT INTO attachments (session_id, id, record, unsent_order) VALUES (?, ?, ?, ?)');
    const withOriginal = { original: { mediaType: 'image/png', bytes: 99, sha256 }, model, sent: true, withheld: null };
    file.run(session.id, one, JSON.stringify(withOriginal), null);
    file.run(session.id, two, JSON.stringify({ model, sent: true, withheld: null }), null);
    file.run(session.id, tool, JSON.stringify({ model, sent: true, withheld: 'Too wide' }), null);
    file.run(session.id, unsent, JSON.stringify({ model, sent: false, withheld: null }), 1);
    const named = [two, one].map((id) => ({ id, mediaType: 'image/jpeg' }));
    const user = { from: { kind: 'person' }, text: 'Look', attachments: named, operationId: one, steered: false };
    old
      .query(
        "INSERT INTO entries (id, session_id, conversation_id, kind, content_json, created_at) VALUES (1, ?, 1, 'user', ?, ?)",
      )
      .run(session.id, JSON.stringify(user), session.createdAt);
    old
      .query(
        `INSERT INTO inputs (session_id, conversation_id, operation_id, run_id, mode, status, sender_json, text, attachments_json, created_at)
         VALUES (?, 1, ?, ?, 'reject', 'done', '{"from":{"kind":"person"}}', 'Look', ?, ?)`,
      )
      .run(session.id, one, two, JSON.stringify(named), session.createdAt);
    old.close();

    const db = new StateDb(path, KEY);
    const files = [
      { id: two, kind: 'image', name: 'image.jpg', mediaType: 'image/jpeg', bytes: 10 },
      { id: one, kind: 'image', name: 'image.png', mediaType: 'image/png', bytes: 99 },
    ];
    const transcript = new Transcript(db, session.id, () => []);
    const [entry] = transcript.entries(1, {});
    assert.deepEqual(entry?.kind === 'user' && entry.user.attachments, files);
    assert.deepEqual(new Inputs(db, session.id, transcript).find(one)?.attachments, files);

    const attachments = new Attachments(db, folder, session.id);
    assert.deepEqual(attachments.take([two, one]), files, 'a message can name them again');
    assert.equal(attachments.take([tool]), undefined, 'what a tool returned is no file of the person');
    assert.deepEqual(db.sql.query('SELECT id FROM attachments WHERE id = ?').all(unsent), []);
    db.close();
  }));

test('a database of an earlier layout is refused and left as it is, however little it lacks', () =>
  withFolder((folder) => {
    const path = join(folder, 'state.db');
    const db = new StateDb(path, KEY);
    storedSession(fakeSession(), db);
    db.sql.run('DROP TABLE thread_deliveries');
    db.close();
    assert.throws(() => new StateDb(path, KEY), /older server/);

    const old = new Database(path);
    assert.equal(old.query('SELECT id FROM sessions').all().length, 1);
    old.close();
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
  assert.equal(readEnv(good).LIVE_CHECK_MS, 15_000);
  assert.equal(readEnv({ ...good, APP_URL: 'http://localhost:8787/' }).APP_URL, 'http://localhost:8787');

  for (const [name, value] of Object.entries({
    APP_URL: 'http://cloud-swe.test',
    GITHUB_APP_PRIVATE_KEY: 'not a PEM',
    MODEL_ID: 'gpt-1',
    KEEPALIVE_INTERVAL_SECONDS: 'four',
    LIVE_CHECK_MS: '0',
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

test('a second server never touches the data of one that runs, which a backup can still read', () =>
  withFolder(async (folder) => {
    const env = readEnv({ ...settings, DATA_DIR: folder });
    const first = new Services(env);
    const backup = new Database(join(folder, 'state.db'), { readwrite: true });
    // As a newer one would find it, which has a change to make.
    backup.run('PRAGMA user_version = 0');
    assert.throws(() => new Services(env), /Another server runs on/);
    assert.deepEqual(backup.query('PRAGMA user_version').get(), { user_version: 0 });
    backup.close();
    await first.close();
  }));
