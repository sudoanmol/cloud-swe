import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';

import { StateDb } from '../src/db/state.ts';
import { conversationTopic, liveSocket } from './support/live-client.ts';
import { answerTitle, modelAnswer } from './support/model-answer.ts';
import { type Call, callApi, headers, model, runEnded, sandboxSettled, waitFor } from './support/rig.ts';
import { sandboxFetch, sandboxLedger } from './support/sandbox-reader.ts';
import { DOCKER, realFetch, type Settings, settings, signIn } from './support/server.ts';

// Below the ports the system gives out, so no other test's server can hold it.
const PORT = 8787;

/** The real `src/index.ts`, in processes of their own over one data folder. Their requests are answered here. */
async function processRig() {
  const folder = await mkdtemp(join(tmpdir(), 'cloud-swe-process-'));
  const dataDir = join(folder, 'data');
  const sandboxes = sandboxLedger();
  const children: Bun.Subprocess[] = [];
  /** Each of the agent's requests to the model, which waits for `answer`. */
  const asked: { pid: number; answer: (calls?: Call[]) => void }[] = [];
  /** Every process that asked for anything. */
  const heard = new Set<number>();
  let intercept: (path: string, method: string) => Promise<Response | undefined> | Response | undefined = () =>
    undefined;
  let db: StateDb | undefined;

  const internet = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = request.headers.get('x-to') ?? '';
      const pid = Number(request.headers.get('x-from'));
      const { hostname, pathname } = new URL(url);
      heard.add(pid);

      if (hostname === 'api.github.com') return Response.json([]);
      const body = request.method === 'GET' ? undefined : await request.text();

      if (hostname === 'api.anthropic.com') {
        const { promise, resolve } = Promise.withResolvers<Response>();
        const titled = answerTitle(body ?? '');

        if (titled) return titled;
        asked.push({ pid, answer: (calls) => resolve(modelAnswer(model.id, calls)) });

        return promise;
      }

      sandboxes.note(request.method, url);

      return (
        (await intercept(pathname, request.method)) ??
        realFetch(url, { method: request.method, headers: request.headers, body, signal: request.signal })
      );
    },
  });

  /** Starts a server. Its requests are all it can be seen by until something calls it. */
  const spawn = (changed: Settings = {}) => {
    const child = Bun.spawn(
      [
        process.execPath,
        '--preload',
        join(import.meta.dirname, 'support/forwarded-fetch.ts'),
        join(import.meta.dirname, '../src/index.ts'),
      ],
      {
        env: {
          ...settings,
          ...DOCKER,
          PATH: process.env.PATH,
          PORT: String(PORT),
          DATA_DIR: dataDir,
          ANTHROPIC_API_KEY: 'fake-key',
          TEST_INTERNET: internet.url.href,
          ...changed,
        },
        stdout: 'inherit',
        stderr: 'pipe',
      },
    );

    children.push(child);

    return child;
  };

  const api = (path: string, method?: string, body?: Parameters<typeof callApi>[3]) =>
    callApi(`http://127.0.0.1:${PORT}`, path, method, body);

  const session = async (id: string) => Session.parse(await (await api(`/v1/sessions/${id}`)).json());

  return {
    dataDir,
    asked,
    heard,
    api,
    live: () => liveSocket(`http://127.0.0.1:${PORT}`, headers),
    session,
    spawn,
    /** Answers for the sandboxes where `next` returns a response. */
    setIntercept: (next: typeof intercept) => {
      intercept = next;
    },
    /** The first server, once it answers, with the test's client signed in. */
    async first(changed?: Settings) {
      const child = spawn(changed);
      await waitFor(() => api('/').catch(() => undefined));
      db = new StateDb(join(dataDir, 'state.db'), settings.MASTER_KEY);
      signIn({ db });

      return child;
    },
    /** Whether the next start opens the session, as the server stored it. */
    awake: (id: string) =>
      db?.sql.query<{ awake: number }, [string]>('SELECT awake FROM sessions WHERE id = ?').get(id)?.awake === 1,
    /** How many entries of the session's transcript are stored. */
    entries: (id: string) =>
      db?.sql.query<{ count: number }, [string]>('SELECT count(*) AS count FROM entries WHERE session_id = ?').get(id)
        ?.count,
    /** A new chat whose sandbox is ready. */
    async create() {
      const response = await api('/v1/sessions', 'POST', { operationId: crypto.randomUUID(), model });
      assert.equal(response.status, 201, await response.clone().text());
      const { id } = CreateSessionResponse.parse(await response.json()).session;

      return waitFor(() => session(id), sandboxSettled);
    },
    /** Sends a message and returns the model request it leads to, still unanswered. */
    async send(id: string) {
      const before = asked.length;
      const message = { operationId: crypto.randomUUID(), text: 'Go' };
      const { activeConversationId } = await session(id);
      const response = await api(`/v1/sessions/${id}/conversations/${activeConversationId}/messages`, 'POST', message);
      assert.equal(response.status, 202, await response.clone().text());

      return waitFor(() => asked[before]);
    },
    settled: (id: string) => waitFor(() => session(id), runEnded),
    async [Symbol.asyncDispose]() {
      for (const child of children) child.kill('SIGKILL');
      await Promise.all(children.map(({ exited }) => exited));
      db?.close();
      await internet.stop(true);
      await sandboxes[Symbol.asyncDispose]();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

/** Stops a server as systemd does, and returns how long it took to exit by itself. */
async function stopped(child: Bun.Subprocess, signal: 'SIGTERM' | 'SIGINT') {
  // oxlint-disable-next-line tests/no-wall-clock -- measures real child server process shutdown duration
  const asked = performance.now();
  child.kill(signal);
  assert.equal(await child.exited, 0);

  // oxlint-disable-next-line tests/no-wall-clock -- measures real child server process shutdown duration
  return performance.now() - asked;
}

test('a stopped server closes its connections and exits, and the next one takes up its unfinished work with no request from a client', async () => {
  await using rig = await processRig();

  const server = await rig.first({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const [{ id: idle }, { id: busy }, { id: settled }] = [await rig.create(), await rig.create(), await rig.create()];

  for (const id of [idle, settled]) {
    (await rig.send(id)).answer();
    await rig.settled(id);
    await waitFor(() => !rig.awake(id), Boolean);
  }

  assert.equal((await rig.api(`/v1/sessions/${settled}/settle`, 'POST', {})).status, 200);
  await rig.send(busy);
  const { activeConversationId } = await rig.session(busy);
  const live = await rig.live();
  live.follow(conversationTopic(busy, activeConversationId));
  assert.equal((await live.read()).kind, 'conversation');

  // The database and its log hold everything the user said.
  const written = readdirSync(rig.dataDir, { recursive: true }).map(String);
  assert.ok(written.includes('state.db'), written.join());

  for (const path of ['', ...written])
    assert.equal(statSync(join(rig.dataDir, path)).mode & 0o077, 0, `${path || 'the folder'} is private`);

  const took = await stopped(server, 'SIGTERM');
  assert.ok(took < 10_000, `it took ${took} ms`);
  // An end that says so, rather than a broken connection.
  assert.equal(await live.closed(), 1001);

  const next = rig.spawn();
  const resumed = await waitFor(() => rig.asked.find(({ pid }) => pid === next.pid));

  resumed.answer();
  assert.equal((await rig.settled(busy)).run.kind, 'completed');
  assert.equal(rig.entries(settled), 2);
});

test('only this machine reaches the server, and a second one on its data stops before it touches a chat', async () => {
  await using rig = await processRig();

  await rig.first();

  const outside = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal);

  assert.ok(outside, 'the machine has another address');
  await assert.rejects(fetch(`http://${outside.address}:${PORT}/`), /Unable to connect/);

  const { id } = await rig.create();
  const request = await rig.send(id);
  const second = rig.spawn({ PORT: String(PORT + 1) });
  assert.notEqual(await second.exited, 0);
  assert.match(await new Response(second.stderr).text(), /Another server runs on/);
  assert.equal(rig.heard.has(second.pid), false, 'it asked nothing of the model or the sandboxes');

  request.answer();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(rig.asked.length, 1);
});

test('a request waits as long as its sandbox takes to start', { timeout: 60_000 }, async () => {
  await using rig = await processRig();
  const release = Promise.withResolvers<undefined>();

  try {
    await rig.first();
    const { id, workspace } = await rig.create();

    assert.equal((await sandboxFetch(workspace.id, '/stop', { method: 'POST', body: '{}' })).status, 200);
    const resuming = Promise.withResolvers<void>();

    rig.setIntercept((path) => {
      if (!path.endsWith('/resume')) return undefined;
      resuming.resolve();

      return release.promise;
    });

    // On a connection of its own: fetch quietly sends a request again when one it reused is cut.
    const read = fetch(`http://127.0.0.1:${PORT}/v1/sessions/${id}/files`, { headers, keepalive: false });
    await resuming.promise;
    // oxlint-disable-next-line tests/no-real-time-wait -- holds request past Bun's 10s default idleTimeout (enforced up to 4s late)
    await sleep(14_500);
    release.resolve(undefined);
    assert.equal((await read).status, 200);
  } finally {
    release.resolve(undefined);
  }
});

test('a stop waits ten seconds for sandboxes that never answer', async () => {
  await using rig = await processRig();
  const listed = Promise.withResolvers<void>();
  const resuming = Promise.withResolvers<void>();
  const never = Promise.withResolvers<Response>().promise;
  let asleep = false;

  // The look for sandboxes nobody uses, which every start makes, and a wake are never answered.
  rig.setIntercept((path, method) => {
    const [, , id = '', action = ''] = path.split('/');

    if (!id || action === 'resume') {
      (id ? resuming : listed).resolve();

      return never;
    }

    return asleep && method === 'GET' && !action ? Response.json({ state: 'stopped' }) : undefined;
  });

  const server = await rig.first();
  const { id } = await rig.create();
  asleep = true;
  void rig.api(`/v1/sessions/${id}/files`).catch(() => undefined);
  await Promise.all([listed.promise, resuming.promise]);
  const took = await stopped(server, 'SIGINT');
  assert.ok(took > 9_000 && took < 15_000, `it took ${took} ms`);
});
