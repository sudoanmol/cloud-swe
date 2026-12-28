import { MessageFrom, SessionId } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import { cutText } from '../lib/text.ts';
import { providerPolicy } from '../sandboxes/index.ts';
import type { WorkspaceProvider } from '../sandboxes/store.ts';
import { through } from './tool-call.ts';

// A message to the agent as it is kept: who it is from, its words, and what only the agent reads around them. A client
// gets the sender as data (`MessageFrom`) and the words alone.

export const Sender = z.object({
  from: MessageFrom,
  before: z.string().optional(),
  after: z.string().optional(),
});

export type Sender = z.infer<typeof Sender>;
export type Said = Sender & { text: string };

/**
 * One that is on its way to a session. `task` and `message` are an agent's own words, and `report` is the server's word
 * that a task has ended. `command` is its word on a command that a session waits for, which comes from the session itself.
 */
export type Delivered = Said & { from: { kind: 'task' | 'message' | 'report' | 'command' } };

/** The sender of what the person writes. */
export const PERSON: Sender = { from: { kind: 'person' } };
export const isPersons = ({ from }: Sender): boolean => from.kind === 'person';
/** Whether the person is behind it: a message of theirs, or what they answered or entered where the agent asked. */
export const isFromPerson = (sender: Sender): boolean =>
  isPersons(sender) || sender.from.kind === 'question' || sender.from.kind === 'secret_request';
/** Whether it is the server's word on what the chat itself started: a subagent's report, or a command's end. */
export const isNews = ({ from }: Sender): boolean => from.kind === 'report' || from.kind === 'command';
/** Words that aren't the user's, between marks that they can't write themselves, so the agent sees where they end. */
export const quoted = (text: string) => `<quoted>\n${text.replaceAll(/<(?=[\s/]*quoted)/gi, '&lt;')}\n</quoted>`;
/** A message as the agent reads it. A task is what a subagent is there for, so it is read as it is. */
export const asRead = ({ from, before = '', text, after = '' }: Said): string =>
  `${before}${text && (from.kind === 'message' || isNews({ from })) ? quoted(text) : text}${after}`;

// How much of a subagent's last answer its report holds. `thread_read` has the rest.
const REPORT_CHARS = 20_000;

// What a subagent is told of its place, after its task.
const subagentOf = (parent: string) =>
  `You are a subagent: you work for the agent that made you, not for the user, who can read along but isn't waiting for you. When you end your turn, your last message goes to that agent as your report, and it sees nothing else of your conversation: say what you did, what you found and what is left. If you can't go on without an answer, ask it: ${through('thread_send', { session: parent, message: '…' })}.`;
const SHARED = `It and other subagents may be at work there too: change only what your task needs, leave changes and processes that aren't yours alone, and use another port if one is taken. Before you end your turn, stop what you started in the background, unless your task is to leave it running. Leave pushing and pull requests to that agent, unless your task says otherwise.`;
const OWN = `You have a sandbox of your own, in which nothing runs yet. The base repository is in it on a branch of your own, at that agent's last commit: what it had not committed isn't there.`;
/** What a copy differs in where it boots anew from its parent's files, without some folders. */
const bootedWithout = (folders: string[]) =>
  `That agent's ${folders.map((folder) => `\`${folder}\``).join(' and ')} ${folders.length === 1 ? "isn't" : "aren't"} there, and services that it enabled with \`systemctl\` do run.`;
const HAND_OVER = `Commit what the other agent should get, in small commits: your report brings it what you have checked out, or your own branch. You can't push.`;

/** Where a subagent in its parent's sandbox works. */
const placeOf = (hasWorktree: boolean) =>
  `You work in that agent's sandbox, ${hasWorktree ? 'in a Git worktree of your own' : 'with its files as they are, committed or not'}.`;

/** The session a message comes from, as data and as the agent reads it. */
function sessionOf(db: StateDb, id: string) {
  const title =
    db.sql
      .query<{ title: string | null }, [string]>("SELECT record ->> 'title' AS title FROM sessions WHERE id = ?")
      .get(id)?.title || null;

  return { ref: { sessionId: SessionId.parse(id), title }, name: named(id, title) };
}

/** A session as an agent reads of it. */
export const named = (id: string, title: string | null | undefined) => (title ? `${id} ("${title}")` : id);

/** An agent's own words to that of another session. */
export function fromAgent(db: StateDb, sender: string, text: string): Delivered {
  const { ref, name } = sessionOf(db, sender);

  return { from: { kind: 'message', ...ref }, before: `[From session ${name}]\n`, text };
}

/** What a subagent is to do, in the words of the agent that makes it. */
export function taskFrom(
  db: StateDb,
  sender: string,
  {
    text,
    hasOwnSandbox,
    hasWorktree = false,
    copiedAt,
  }: { text: string; hasOwnSandbox: boolean; hasWorktree?: boolean; copiedAt?: WorkspaceProvider },
): Delivered {
  const { ref, name } = sessionOf(db, sender);
  const lacks = copiedAt ? providerPolicy(copiedAt).copyLacks : [];
  const own = `${lacks.length > 0 ? `${OWN} ${bootedWithout(lacks)}` : OWN} ${HAND_OVER}`;

  return {
    from: { kind: 'task', ...ref },
    before: `[Task from session ${name}]\n\n`,
    text,
    after: `\n\n${subagentOf(sender)}\n\n${hasOwnSandbox ? own : `${placeOf(hasWorktree)} ${SHARED}`}`,
  };
}

/** How a subagent's task ended. */
export type Ending = Pick<Extract<MessageFrom, { kind: 'report' }>, 'state' | 'reason'>;

const ENDED = { completed: 'done', failed: 'failed', cancelled: 'stopped by the user' } as const;

/** The report of a subagent whose last message was `answer`. `left` says what it left behind. */
export function reportOf(
  db: StateDb,
  subagent: string,
  { state, reason }: Ending,
  answer: string,
  left: string,
): Delivered {
  const { ref, name } = sessionOf(db, subagent);
  const why = reason === undefined ? ENDED[state] : `${ENDED[state]}: ${reason}`;
  const isLong = answer.length > REPORT_CHARS;

  return {
    from: { kind: 'report', ...ref, state, ...(reason !== undefined && { reason }) },
    before: `[Report of your subagent ${name}]\n\nState: ${why}${answer ? '\n\nIts last message:\n' : ''}`,
    text: cutText(answer, REPORT_CHARS),
    after: `${isLong ? `\n[… cut: read the rest with ${through('thread_read', { session: subagent })}]` : ''}${left}`,
  };
}
