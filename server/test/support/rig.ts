import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { inspect } from 'node:util';

import { ApiError, type Entry, type MessageFrom, type Session, type Snapshot } from '@cloud-swe/protocol';
import type { ToolCall } from '@earendil-works/pi-ai';

import { token } from './server.ts';
import { RARE_TOOLS } from './tool-names.ts';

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

/** The status and code of a request the server refused. */
export const refusal = async (response: Response) => ({
  status: response.status,
  code: ApiError.parse(await response.json()).error.code,
});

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

/** A call of a tool, through `tool_call` for one that isn't in the model's list. */
export const call = (name: string, args: Call['arguments'] = {}): Call => ({
  id: crypto.randomUUID(),
  ...(RARE_TOOLS.includes(name)
    ? { name: 'tool_call', arguments: { tool: name, arguments: args } }
    : { name, arguments: args }),
});

/** An option of a question for the user. */
export const option = (label: string) => ({ label, description: `About ${label}` });
export const cacheQuestion = { question: 'Which cache?', header: 'Cache', options: [option('Redis'), option('LRU')] };
export const askQuestion = (question = cacheQuestion) => call('ask_user_question', { questions: [question] });

export const askKey = () =>
  call('request_network_secret', { name: 'KEY', hosts: ['api.example.test'], reason: 'For the API' });

/** The first message of the person's that says `text`. */
export function userMessage(entries: readonly Entry[], text: string) {
  const found = entries.find(
    (entry) =>
      entry.kind === 'message' &&
      entry.role === 'user' &&
      entry.content.some((block) => block.kind === 'text' && block.text.includes(text)),
  );

  assert.ok(found?.kind === 'message', `no user message with "${text}"`);

  return found;
}

/** The first message of a kind of sender: who that is, and the words a client shows. */
export function messageFrom<K extends MessageFrom['kind']>({ entries }: Snapshot['history'], kind: K) {
  const isSought = (from?: MessageFrom): from is Extract<MessageFrom, { kind: K }> => from?.kind === kind;

  for (const entry of entries)
    if (entry.kind === 'message' && isSought(entry.from)) {
      const [said] = entry.content;

      return { from: entry.from, text: said?.kind === 'text' ? said.text : undefined };
    }

  throw new assert.AssertionError({ message: `no message from a ${kind}` });
}

/** Whether a session's sandbox is there, or could not be made. A new chat is created before it is. */
export const sandboxSettled = ({ workspace }: Session) => workspace.state !== 'starting';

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

  // Looks often at first, because most of what a test waits for is there within a few milliseconds.
  for (let pause = 1; ; pause = Math.min(pause * 2, 25)) {
    const value = await read();

    if (done ? done(value) : value !== undefined) return value;

    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${String(done ?? read)}`);
    await setTimeout(pause);
  }
}

/**
 * Everything the databases under `dataDir` hold, as text: each table of each one. A blob is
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
