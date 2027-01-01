// One task's own cloud-swe server, and the chat in it, driven through the API as the app drives it.

import { Database } from 'bun:sqlite';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';

import {
  CreateSessionResponse,
  type Entry,
  HistoryResponse,
  type LiveState,
  type ModelChoice,
  OperationReceipt,
  Session,
  type SessionEvent,
} from '@cloud-swe/protocol';
import { LiveFrame, type LiveRequest, type LiveTopic } from '@cloud-swe/protocol/live';
import type { z } from 'zod';

import type { Box } from './container.ts';
import { ROOT } from './shell.ts';

const USER = '1';
const SILENCE_MS = 30_000;

/** A port free right now. Its user takes it moments later. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject);

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === 'object' ? resolve(address.port) : reject(new Error('No free port')),
      );
    });
  });

type ServerStart = {
  dataDir: string;
  log: string;
  sandbox: { url: string; token: string };
  /** The model key, the tracing settings and the experiment's: only this process gets them. */
  env: Record<string, string>;
};

export type Server = Awaited<ReturnType<typeof startServer>>;

/** Starts this checkout's server over an empty data folder, with a client signed in. */
export async function startServer({ dataDir, log, sandbox, env }: ServerStart) {
  const port = await freePort();
  const token = randomBytes(32).toString('base64url');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { PATH = '', HOME = '', TMPDIR = '/tmp' } = process.env;

  const child = Bun.spawn(
    [process.execPath, '--preload', join(import.meta.dirname, 'preload.ts'), 'server/src/index.ts'],
    {
      cwd: ROOT,
      // Nothing else of ours: not another provider's key, nor a setting meant for the live server.
      env: {
        PATH,
        HOME,
        TMPDIR,
        ...env,
        DATA_DIR: dataDir,
        MASTER_KEY: randomBytes(32).toString('hex'),
        APP_URL: `http://127.0.0.1:${port}`,
        PORT: String(port),
        GITHUB_ALLOWED_USER_ID: USER,
        GITHUB_APP_CLIENT_ID: 'eval',
        GITHUB_APP_CLIENT_SECRET: 'eval',
        GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        WORKSPACE_BACKEND: 'docker',
        DOCKER_SANDBOX_URL: sandbox.url,
        DOCKER_SANDBOX_TOKEN: sandbox.token,
      },
      // It ends when this process does, however that ends: see preload.ts.
      stdin: 'pipe',
      stdout: Bun.file(log),
      stderr: Bun.file(`${log}.err`),
    },
  );

  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const send = async (method: 'GET' | 'POST', path: string, body?: object) => {
    if (child.exitCode !== null) throw new Error(`The server ended with ${child.exitCode}; see ${log}.err`);

    return fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(120_000),
    });
  };

  for (let tries = 0; ; tries++) {
    // Any answer will do; without a sign-in it is a refusal.
    if (
      await send('GET', '/v1/models').then(
        () => true,
        () => false,
      )
    )
      break;
    if (tries === 100) throw new Error(`The server didn't start; see ${log}.err`);
    await Bun.sleep(100);
  }

  // As signing in with GitHub would, and as signIn() in server/test/support/server.ts does.
  const db = new Database(join(dataDir, 'state.db'));
  const now = Date.now();
  db.run('PRAGMA busy_timeout = 5000');
  db.query('INSERT INTO auth_sessions (token_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    createHash('sha256').update(token).digest('base64url'),
    USER,
    now,
    now + 30 * 86_400_000,
  );

  return {
    db,
    headers,
    send,
    url: (path: string) => `http://127.0.0.1:${port}${path}`,
    /** Ends the server as a restart would. What runs in the sandbox stays. */
    async stop() {
      db.close();
      child.kill('SIGTERM');
      const late = setTimeout(() => child.kill('SIGKILL'), 20_000);
      await child.exited;
      clearTimeout(late);
    },
  };
}

async function answered<S extends z.ZodType>(schema: S, response: Response): Promise<z.output<S>> {
  const body = await response.text();

  if (!response.ok) throw new Error(`The server answered ${response.status}: ${body.slice(0, 500)}`);

  return schema.parse(JSON.parse(body));
}

/**
 * Creates the task's chat, then its container, which needs the sandbox's ID the server picked. The server makes the
 * sandbox in the background and tries again for the first message, so it doesn't matter that the first try finds nothing.
 */
export async function createChat(server: Server, model: ModelChoice, startSandbox: (id: string) => Promise<Box>) {
  const request = { operationId: crypto.randomUUID(), model };
  const { session } = await answered(CreateSessionResponse, await server.send('POST', '/v1/sessions', request));

  return { box: await startSandbox(session.workspace.id), session };
}

/** The frames of one connection that follows the topic, until it ends, is silent or is not wanted any longer. */
async function* framesOf(server: Server, topic: LiveTopic, signal: AbortSignal): AsyncGenerator<LiveFrame> {
  const socket = new WebSocket(server.url('/v1/live').replace(/^http/, 'ws'), { headers: server.headers });
  const ask = (request: LiveRequest) => socket.send(JSON.stringify(request));
  const arrived: string[] = [];
  let heardAt = Date.now();
  let isOver = false;
  let wake = Promise.withResolvers<void>();

  const stir = () => {
    wake.resolve();
    wake = Promise.withResolvers();
  };

  const end = () => {
    isOver = true;
    stir();
  };

  const watch = setInterval(() => {
    if (Date.now() - heardAt > SILENCE_MS) end();
    else if (socket.readyState === WebSocket.OPEN) ask({ kind: 'ping' });
  }, SILENCE_MS / 3);

  socket.addEventListener('open', () => ask({ kind: 'follow', id: 1, topic }));
  socket.addEventListener('close', end);
  socket.addEventListener('message', ({ data }) => {
    heardAt = Date.now();
    arrived.push(String(data));
    stir();
  });
  signal.addEventListener('abort', end, { once: true });

  try {
    for (;;) {
      const text = arrived.shift();

      if (text !== undefined) yield LiveFrame.parse(JSON.parse(text));
      else if (isOver) return;
      else await wake.promise;
    }
  } finally {
    clearInterval(watch);
    signal.removeEventListener('abort', end);
    socket.close();
  }
}

/** The conversation's events. A lost connection is opened again from the start, which sends a whole snapshot first. */
async function* events(server: Server, topic: LiveTopic, signal: AbortSignal): AsyncGenerator<SessionEvent> {
  while (!signal.aborted) {
    for await (const frame of framesOf(server, topic, signal)) {
      if (frame.kind === 'conversation') yield* frame.events;
      if (frame.kind === 'ended') break;
    }

    if (signal.aborted) return;
    // Throws when it is the server that is gone.
    await server.send('GET', '/v1/models');
    await Bun.sleep(500);
  }
}

/** Where the time of a run went, in milliseconds. `waiting` is the wait after a provider's failure. */
type Clock = { model: number; tool: number; waiting: number };

const phaseOf = (session: Session, live: LiveState): keyof Clock => {
  // A chat that waits for its subagents has no request open either.
  if (session.run.kind === 'waiting' || live.tools.some(({ outcome }) => outcome.kind === 'running')) return 'tool';

  return session.run.kind === 'retrying' ? 'waiting' : 'model';
};

export type Chat = { session: Session; entries: Entry[]; ended: string; wallMs: number; clock: Clock };

async function history(server: Server, path: string): Promise<Entry[]> {
  const pages: Entry[][] = [];
  let cursor: string | null = null;

  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page: HistoryResponse = await answered(
      HistoryResponse,
      await server.send('GET', `${path}?limit=100${query}`),
    );
    pages.unshift(page.entries);
    cursor = page.nextCursor;
  } while (cursor);

  return pages.flat();
}

type HistoryResponse = z.infer<typeof HistoryResponse>;

/** Follows a run until `done` says the session shows its end, or the time is up. Returns undefined when it was. */
async function follow(
  server: Server,
  topic: LiveTopic,
  timeoutMs: number,
  clock: Clock,
  done: (session: Session) => boolean,
): Promise<Session | undefined> {
  let state: { session: Session; live: LiveState } | undefined;
  let since = Date.now();
  let phase: keyof Clock = 'model';

  const count = () => {
    const now = Date.now();
    clock[phase] += now - since;
    since = now;
  };

  for await (const event of events(server, topic, AbortSignal.timeout(timeoutMs))) {
    if (event.kind === 'snapshot') state = event.snapshot;
    else if (event.kind === 'session' && state) state = { ...state, session: event.session };
    else if (event.kind === 'live' && state) state = { ...state, live: event.live };

    if (!state) continue;
    count();
    phase = phaseOf(state.session, state.live);

    if (done(state.session)) return state.session;
  }

  count();

  return undefined;
}

/** Sends the message, waits for its run to end or for `timeoutMs`, when it cancels the run, and reads the result. */
export async function runChat(server: Server, created: Session, text: string, timeoutMs: number): Promise<Chat> {
  const path = `/v1/sessions/${created.id}/conversations/${created.activeConversationId}`;
  const topic: LiveTopic = {
    kind: 'conversation',
    sessionId: created.id,
    conversationId: created.activeConversationId,
  };

  const startedAt = Date.now();
  const message = { operationId: crypto.randomUUID(), text };
  await answered(OperationReceipt, await server.send('POST', `${path}/messages`, message));
  const clock = { model: 0, tool: 0, waiting: 0 };

  const isDone = ({ run, pending }: Session) =>
    pending.length === 0 && (run.kind === 'completed' || run.kind === 'cancelled' || run.kind === 'failed');

  const finished = await follow(server, topic, timeoutMs, clock, isDone);
  const wallMs = Date.now() - startedAt;

  if (!finished) {
    // The newest run: a report may have started another since.
    const { run } = await answered(Session, await server.send('GET', `/v1/sessions/${created.id}`));

    if ('runId' in run)
      await server.send('POST', `${path}/cancel`, { operationId: crypto.randomUUID(), runId: run.runId });

    await follow(server, topic, 60_000, { model: 0, tool: 0, waiting: 0 }, isDone);
  }

  const session = await answered(Session, await server.send('GET', `/v1/sessions/${created.id}`));
  const { run } = session;
  const how = run.kind === 'failed' ? `failed: ${run.code}` : run.kind;

  return {
    session,
    entries: await history(server, `${path}/history`),
    ended: finished ? how : 'timeout',
    wallMs,
    clock,
  };
}
