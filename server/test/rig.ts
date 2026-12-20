/**
 * Path: server/test/rig.ts
 * Used by: server/test/{account.test,anthropic-live.test,archive.test,attachments.test,auth.test,background-recovery.test,background.test,browser.test,codemode.test,command-outage.test,command-recovery.test,compaction.test,controls.test,credentials.test,delta-stream.test,e2b-live.test,egress.test,ended-run.test,environment-delivery.test,environments.test,git-clone-access.test,git-env,git-proxy.test,github-live.test,held-rig,initial-repo.test,interaction.test,lifecycle-rig,lifecycle.test,long-response.test,messages.test,model-answer,model-choice.test,model-errors.test,native-content.test,network-proxy.test,revyl.test,rewind.test,sandbox-cap.test,sandbox-reads.test,sandbox-sweep.test,secret-requests.test,sent-marks.test,session-delete.test,session-list.test,session-search.test,session-title.test,sessions.test,sse-disconnect.test,tool-events.test,tool-images.test,tools.test,transcript.test,two-clients.test,withdraw-input.test,workspace.test}.ts.
 * Purpose: What every Worker test shares: the test account and model, a deadline-based wait that fails loudly, and readers of the sandbox double and stored Threads.
 */

import { readdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { inspect } from 'node:util';
import { deserialize } from 'node:v8';

import { CommandIdentity, type Session } from '@cloud-swe/protocol';
import { FileContent, ShellProgress } from '@cloud-swe/protocol/tools';
import type { ToolCall } from '@earendil-works/pi-ai';

import { commandPrefix } from '../src/sandbox/runner.ts';
import { token } from './runtime.ts';
import { DockerCommand } from './sandbox-tools.ts';

/** The model every test session asks for; the scripted answers say the same. */
export const model = { provider: 'anthropic', id: 'claude-sonnet-5-5' };

/** The signed-in test account's request headers. */
export const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A signed-in call to the Worker at `base`, with a JSON body when one is given. */
export function callApi(base: URL | string, path: string, method = 'GET', body?: Json) {
  const init: RequestInit = { method, headers };

  if (body !== undefined) init.body = JSON.stringify(body);

  return fetch(new URL(path, base), init);
}

/**
 * Everything this process and the Worker print while `run` runs. Workerd's output reaches this process a moment later:
 * with `until`, the capture goes on until that is printed, and fails if it isn't within 10 s; without, it goes on
 * for a fixed half second, which is only enough to show that nothing was printed.
 */
export async function printed(run: () => Promise<void>, until?: RegExp) {
  const writes = [mock.method(process.stdout, 'write'), mock.method(process.stderr, 'write')];
  const text = () => writes.flatMap((write) => write.mock.calls.map((call) => String(call.arguments[0]))).join('');

  try {
    await run();

    if (until) await waitFor(() => until.test(text()) || undefined, undefined, 10_000);
    else await setTimeout(500);
  } finally {
    for (const write of writes) write.mock.restore();
  }

  return text();
}

/** A tool call a scripted model answer makes. */
export type Call = Pick<ToolCall, 'id' | 'name' | 'arguments'>;

/** Whether a session's run has reached an end state. */
export const runEnded = (session: Session) => ['completed', 'cancelled', 'failed'].includes(session.run.kind);

/** Polls `read` until `done` accepts its value (by default: until it is defined), and throws on the deadline. */
export function waitFor<T>(
  read: () => Promise<T | undefined> | T | undefined,
  done?: undefined,
  timeoutMs?: number,
): Promise<T>;
export function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs?: number): Promise<T>;
export async function waitFor<T>(
  read: () => Promise<T> | T,
  done?: (value: T) => boolean,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await read();

    if (done ? done(value) : value !== undefined) return value;

    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${String(done ?? read)}`);
    await setTimeout(25);
  }
}

const sandboxUrl = (workspaceId: string, route: string) =>
  new URL(`/workspaces/${workspaceId}/${route}`, process.env.DOCKER_SANDBOX_URL ?? 'http://sandbox:9000');

/** A file in the Docker sandbox double, read past the Worker; undefined when it can't be read. */
export async function sandboxFile(workspaceId: string, path: string): Promise<string | undefined> {
  const response = await fetch(sandboxUrl(workspaceId, 'file?path=' + encodeURIComponent(path)), {
    headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN ?? ''}` },
  });

  return response.ok ? FileContent.parse(await response.json()).content : undefined;
}

/**
 * The sandboxes a test made in a Docker double, so it can delete them when it ends: all tests share one container,
 * and deleting a sandbox kills what still runs there. `note` takes each outbound request the Worker sends;
 * `add` takes a sandbox made straight in the shared double.
 */
export function sandboxLedger() {
  const made = new Map<string, string>();

  return {
    note(method: string, url: string, authorization: string | null) {
      const { origin, pathname } = new URL(url);

      if (method === 'PUT' && /^\/workspaces\/[^/]+$/.test(pathname)) made.set(origin + pathname, authorization ?? '');
    },
    add(workspaceId: string) {
      made.set(sandboxUrl(workspaceId, '').href.replace(/\/$/, ''), `Bearer ${process.env.DOCKER_SANDBOX_TOKEN ?? ''}`);
    },
    async deleteAll() {
      await Promise.all(
        [...made].map(([url, authorization]) =>
          fetch(url, { method: 'DELETE', headers: { Authorization: authorization } }).catch(() => undefined),
        ),
      );
      made.clear();
    },
  };
}

/** The workspace and operation a supervisor command sent to the Docker double's /commands route runs for. */
export function commandIdentity(body: string) {
  const { command } = DockerCommand.parse(JSON.parse(body));

  return CommandIdentity.parse({
    workspaceId: /"workspaceId":"([a-f0-9-]+)"/.exec(command)?.[1],
    operationId: /"operationId":"([a-f0-9-]+)"/.exec(command)?.[1],
  });
}

/** The supervisor's progress file for a command, or undefined before it exists. */
export async function commandProgress(
  identity: ReturnType<typeof CommandIdentity.parse>,
): Promise<ShellProgress | undefined> {
  const text = await sandboxFile(identity.workspaceId, commandPrefix(identity) + '.json');

  return text === undefined ? undefined : ShellProgress.parse(JSON.parse(text));
}

/** Runs a script in the session's sandbox (outside any Pi tool) and returns its output and exit code. */
export async function sandboxRun(workspaceId: string, script: string, timeoutMs = 30_000) {
  const name = crypto.randomUUID();
  const command = `( ${script} ) > .${name}.out 2>&1; echo $? > .${name}.rc`;

  const started = await fetch(sandboxUrl(workspaceId, 'commands'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN ?? ''}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ command }),
  });

  if (!started.ok) throw new Error('Sandbox command failed to start');
  const code = await waitFor(() => sandboxFile(workspaceId, `.${name}.rc`), undefined, timeoutMs);

  return { code: Number.parseInt(code, 10), output: (await sandboxFile(workspaceId, `.${name}.out`)) ?? '' };
}

/** The SQLite files of every Session Thread a stopped or running Worker persisted under `storage`. */
export async function threadDatabases(storage: string): Promise<string[]> {
  const files = await readdir(storage, { recursive: true });

  return files
    .filter((name) => name.endsWith('.sqlite') && name.includes('SessionThreadV2'))
    .map((name) => join(storage, name));
}

/**
 * Everything every Session Thread stores, as text: each table of each database, KV included. A blob is read as
 * Latin-1 and as UTF-16 at both byte alignments, and decoded too when it is a V8-serialized KV value: V8 stores a
 * string with any character past U+00FF as two-byte UTF-16, which a Latin-1 read alone never matches.
 */
export async function storedText(storage: string): Promise<string> {
  const parts: string[] = [];
  const databases = await threadDatabases(storage);

  if (databases.length === 0) throw new Error('No Session Thread database under ' + storage);

  for (const path of databases) {
    const database = new DatabaseSync(path, { readOnly: true });

    try {
      const tables = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();

      for (const { name } of tables) {
        const rows = database.prepare(`SELECT * FROM "${String(name)}"`);
        rows.setReadBigInts(true);

        for (const row of rows.all()) {
          for (const value of Object.values(row))
            parts.push(...(value instanceof Uint8Array ? blobText(value) : [String(value)]));
        }
      }
    } finally {
      database.close();
    }
  }

  return parts.join('\n');
}

/** Every way a stored blob can hold a string. */
function blobText(value: Uint8Array): string[] {
  const bytes = Buffer.from(value);
  const texts = [bytes.toString('latin1'), bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le')];

  try {
    const options = { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity, breakLength: Infinity };
    texts.push(inspect(deserialize(bytes), options));
  } catch {
    // Not a V8-serialized value: the raw reads above cover it.
  }

  return texts;
}

/** A raw HTTP call, so hop-by-hop headers and the body's last bytes are under the test's control. */
export function raw(base: URL, path: string, headers: Record<string, string>, method = 'GET') {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
    (resolve, reject) => {
      const call = httpRequest(new URL(path, base), { method, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }),
        );
        response.on('error', reject);
      });

      call.on('error', reject);
      call.end();
    },
  );
}
