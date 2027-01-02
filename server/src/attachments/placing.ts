import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { attachedPath } from '../harness/attached.ts';
import { SessionStore } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { sharing } from '../harness/threads.ts';
import { singleFlight, timeoutSignal, untilAborted } from '../lib/concurrency.ts';
import { logFault } from '../lib/errors.ts';
import { quote } from '../lib/text.ts';
import { platformPath, type Sandbox } from '../sandboxes/index.ts';
import { MAX_TRANSFER_BYTES } from '../sandboxes/provider.ts';
import { Attachments } from './attachments.ts';

// Puts the files the person attached into the sandbox, before the first tool call that could open one. So an attachment
// alone never wakes a sandbox, and one that was replaced gets them again.

type Host = { db: StateDb; env: Pick<Env, 'DATA_DIR'> };
type Due = { id: string; session_id: string; name: string };

const LOOK_MS = 10_000;
const WRITE_MS = 2 * 60_000;

/**
 * The files of every chat that works in the sandbox made for `owner` which aren't known to be in `workspaceId`. Only those
 * of messages the agent was given and still has: the person can take back one that waits, and go back to before one.
 */
function dueIn(db: StateDb, owner: string, workspaceId: string): Due[] {
  const files = db.sql.query<Due, [string, string]>(
    `SELECT id, session_id, record ->> 'name' AS name FROM attachments
     WHERE session_id = ? AND record ->> 'name' IS NOT NULL AND placed_in IS NOT ?`,
  );

  return sharing(db, owner).flatMap((session) => {
    const due = files.all(session, workspaceId);
    if (due.length === 0) return [];
    const { conversationId } = new SessionStore(db, session).requireSession();
    const attached = new Transcript(db, session, () => []).attached(conversationId);

    return due.filter(({ id }) => attached.has(id));
  });
}

/** Whether `owner`'s sandbox still lacks an attached file that must be placed before a copy save. */
export const hasUnplacedAttachments = (db: StateDb, owner: string, workspaceId: string) =>
  dueIn(db, owner, workspaceId).length > 0;

/** Which of the files are in the sandbox, by one look. One that is there is there in full. */
async function present(sandbox: Sandbox, files: readonly string[]): Promise<Set<string>> {
  const look = files.map((file, at) => `[ ! -e ${quote(file)} ] || echo there:${at}`);
  const { exitCode, stdout } = await sandbox.exec(look.join('\n'), LOOK_MS);

  if (exitCode !== 0) throw new Error('The sandbox could not be looked at');

  return new Set([...stdout.matchAll(/^there:(\d+)$/gm)].flatMap(([, at]) => files[Number(at)] ?? []));
}

async function write(sandbox: Sandbox, file: string, from: string) {
  const partial = `${file}.part`;
  await sandbox.mkdir(posix.dirname(file), timeoutSignal(LOOK_MS));
  await sandbox.write(partial, await readFile(from), timeoutSignal(WRITE_MS), MAX_TRANSFER_BYTES);
  const { exitCode } = await sandbox.exec(`mv -f ${quote(partial)} ${quote(file)}`, LOOK_MS);

  if (exitCode !== 0) throw new Error('An attached file could not be put in place');
}

type Outcome = { placed: (file: Due) => void; lost: (file: Due) => void };

/** Puts the files that aren't there into the sandbox, and says of each what became of it: lost if the server's own is. */
async function put({ db, env }: Host, sandbox: Sandbox, due: readonly Due[], { placed, lost }: Outcome) {
  const root = await sandbox.root();
  const at = (file: Due) => platformPath(root, attachedPath(file));
  const there = await present(sandbox, due.map(at));

  for (const file of due) {
    const from = new Attachments(db, env.DATA_DIR, file.session_id).file(file.id, 'original');

    // One that is there stays as it is: the agent may have changed it.
    if (there.has(at(file))) placed(file);
    else if (from.ok && existsSync(from.value.path)) {
      await write(sandbox, at(file), from.value.path);
      placed(file);
    } else lost(file);
  }
}

const NOT_PLACED = (names: string) =>
  `These attached files could not be put into the sandbox: ${names}. They are not at the path their message gives. Your next tool call tries again.`;
const LOST = (names: string) =>
  `The server has lost this attached file: ${names}. It is not at the path its message gives. Ask the user to attach it again if you need it.`;

/** Tells each chat of its own files. */
function tell(db: StateDb, files: readonly Due[], notice: (names: string) => string) {
  for (const [session, own] of Map.groupBy(files, (file) => file.session_id))
    new SessionStore(db, session).addNotice(notice(own.map(({ name }) => JSON.stringify(name)).join(', ')));
}

/** Returns whether all of them are there now. What isn't is told to the agent, and tried again at its next call. */
async function place(host: Host, owner: string, sandbox: Sandbox): Promise<boolean> {
  const { db } = host;
  const due = dueIn(db, owner, sandbox.id);
  if (due.length === 0) return true;
  const left = new Set(due);
  // The sandbox may be started while this looks and writes, on files of an older save. `forgetPlaced` then removes the
  // mark, and the file is looked for again.
  const mark = `placing ${crypto.randomUUID()}`;
  const set = db.sql.query('UPDATE attachments SET placed_in = ? WHERE session_id = ? AND id = ?');
  const settle = db.sql.query('UPDATE attachments SET placed_in = ? WHERE session_id = ? AND id = ? AND placed_in = ?');
  for (const { id, session_id } of due) set.run(mark, session_id, id);

  const placed = (file: Due) => {
    settle.run(sandbox.id, file.session_id, file.id, mark);
    left.delete(file);
  };

  const lost = (file: Due) =>
    db.transaction(() => {
      placed(file);
      tell(db, [file], LOST);
    });

  try {
    await put(host, sandbox, due, { placed, lost });

    return true;
  } catch (error) {
    logFault('Attachments not placed', error, { chat: owner, sandbox: sandbox.id });
    tell(db, [...left], NOT_PLACED);

    return false;
  }
}

const placing = singleFlight<boolean>();

/**
 * Puts what the person attached into the sandbox of `owner`, for a tool call that starts now. Calls side by side share
 * one try. It never fails the call, which may have no use for the files.
 */
export async function placeAttachments(host: Host, owner: string, sandbox: Sandbox, signal: AbortSignal) {
  while (dueIn(host.db, owner, sandbox.id).length > 0)
    if (
      !(await untilAborted(
        placing.run(sandbox.id, () => place(host, owner, sandbox)),
        signal,
      ))
    )
      return;
}

/** Once every try that goes on now has ended. */
export const placingSettled = () => placing.settled();

/** Before the sandbox of `owner` starts again: its files may be older than what was put into it. */
export function forgetPlaced(db: StateDb, owner: string) {
  for (const session of sharing(db, owner))
    db.sql.query('UPDATE attachments SET placed_in = NULL WHERE session_id = ?').run(session);
}
