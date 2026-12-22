/**
 * Path: server/test/rig.ts
 * Used by: server/test/{account.test,anthropic-live.test,archive.test,attachments.test,auth.test,background-recovery.test,background.test,codemode.test,command-outage.test,command-recovery.test,compaction.test,controls.test,credentials.test,delta-stream.test,e2b-live.test,ended-run.test,environment-delivery.test,environments.test,git-env,github-access.test,github-live.test,held-rig,initial-repo.test,interaction.test,killed-server,killed-server.test,lifecycle-rig,lifecycle.test,long-response.test,messages.test,model-answer,model-choice.test,model-errors.test,models.test,native-content.test,network-secrets.test,pi-harness.test,provider-live.test,rewind.test,sandbox-cap.test,sandbox-reader,sandbox-reads.test,sandbox-sweep.test,scheduler.test,secret-requests.test,sent-marks.test,session-delete.test,session-list.test,session-search.test,session-title.test,sessions.test,sse-disconnect.test,tool-events.test,tool-images.test,tools.test,transcript.test,two-clients.test,withdraw-input.test}.ts.
 * Purpose: What every server test shares: the test account and model, a deadline-based wait that fails loudly, and readers of the server's logs and stored databases.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { inspect } from 'node:util';

import type { Session } from '@cloud-swe/protocol';
import type { ToolCall } from '@earendil-works/pi-ai';

import { token } from './server.ts';

/** The model every test session asks for; the scripted answers say the same. */
export const model = { provider: 'anthropic', id: 'claude-sonnet-5-6' };

/** The signed-in test account's request headers. */
export const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A signed-in call to the server at `base`, with a JSON body when one is given. */
export function callApi(base: URL | string, path: string, method = 'GET', body?: Json) {
  const init: RequestInit = { method, headers };

  if (body !== undefined) init.body = JSON.stringify(body);

  return fetch(new URL(path, base), init);
}

/** Everything the server logs while `run` runs, and then until it has logged `until`, if given. */
export async function printed(run: () => Promise<void>, until?: RegExp) {
  const lines: string[] = [];
  const own = { ...console };

  const record = (...values: Parameters<typeof console.error>) =>
    void lines.push(values.map((value) => inspect(value, { depth: Infinity })).join(' '));

  Object.assign(console, { log: record, info: record, warn: record, error: record });

  try {
    await run();

    if (until) await waitFor(() => lines.some((line) => until.test(line)), Boolean, 10_000);
  } finally {
    Object.assign(console, own);
  }

  return lines.join('\n');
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

/**
 * Everything the databases under `dataDir` hold, as text: each table of the main one and of each session's. A blob is
 * read as Latin-1, which finds any plain text in it.
 */
export async function storedText(dataDir: string): Promise<string> {
  const files = (await readdir(dataDir, { recursive: true })).filter((name) => name.endsWith('.db'));

  if (files.length === 0) throw new Error('No database under ' + dataDir);
  const parts: string[] = [];

  for (const file of files) {
    const database = new DatabaseSync(join(dataDir, file), { readOnly: true });

    try {
      const tables = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();

      for (const { name } of tables) {
        const rows = database.prepare(`SELECT * FROM "${String(name)}"`);
        rows.setReadBigInts(true);

        for (const value of rows.all().flatMap((row) => Object.values(row)))
          parts.push(value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value));
      }
    } finally {
      database.close();
    }
  }

  return parts.join('\n');
}
