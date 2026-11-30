/**
 * Path: server/src/thread-store.ts
 * Used by: server/src/git/access.ts, server/src/prompts/index.ts, server/src/sandbox/{background,command-lifecycle,commands,egress,environment,host}.ts, server/src/sessions/{background,cancellation,conversations,follow-up-delivery,keep-alive,messages,projection,subagent-host,summary,thread,workspace-ready}.ts, server/src/tools/{background,environment,message-agent,secret-requests,subagent-tasks,subagents,todo}.ts.
 * Purpose: The Session DO's session, message-intent and cancellation storage keys and their parsing, in one place, with the session's threads and each conversation's current-message and current-cancellation pointers.
 */

import { sessionTitle } from '@cloud-swe/protocol';
import {
  CancelOperation,
  ConversationPointers,
  MessageOperation,
  RewindOperation,
  StoredSession,
  type StoredThread,
} from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { type KvReader as Reader, type KvWriter as Writer, reading, readParsed } from './storage.ts';

export async function readSession(storage: Reader): Promise<StoredSession | undefined> {
  return readParsed(storage, 'session', StoredSession);
}

export async function requireSession(storage: Reader): Promise<StoredSession> {
  return reading(StoredSession).parse(await storage.get<unknown>('session'));
}

export async function writeSession(storage: Writer, session: z.input<typeof StoredSession>) {
  await storage.put('session', StoredSession.parse(session));
}

/** The session's primary thread, whose ID is the session's. */
export function primaryThread(session: StoredSession): StoredThread {
  const [primary] = session.threads;

  if (!primary) throw new Error('A session has a primary thread');

  return primary;
}

export const threadById = (session: StoredSession, id: string): StoredThread | undefined =>
  session.threads.find((thread) => thread.id === id);

/**
 * The thread a conversation belongs to: the subagent whose active conversation it is, otherwise the primary. A subagent's
 * conversation is never rewound, so every other conversation, active or cut, is the primary's.
 */
export const threadOfConversation = (session: StoredSession, conversationId: string): StoredThread =>
  session.threads.find((thread) => thread.kind === 'subagent' && thread.conversationId === conversationId) ??
  primaryThread(session);

/** Rewrites one thread of the stored session. Call it in a transaction when other writes must go with it. */
export async function updateThread(
  storage: Reader & Writer,
  id: string,
  change: (thread: StoredThread) => StoredThread,
): Promise<void> {
  const session = await requireSession(storage);

  if (!threadById(session, id)) throw new Error('Unknown thread');
  const threads = session.threads.map((thread) => (thread.id === id ? change(thread) : thread));

  await writeSession(storage, { ...session, threads });
}

/**
 * Appends a thread, unless one already has its name: the check runs in the same write, so of two same-name spawns one
 * wins. Returns whether it was added.
 */
export async function addThread(storage: Reader & Writer, thread: StoredThread): Promise<boolean> {
  const session = await requireSession(storage);

  if (session.threads.some(({ id, name }) => id === thread.id || (name !== null && name === thread.name))) return false;
  await writeSession(storage, { ...session, threads: [...session.threads, thread] });

  return true;
}

export async function readMessage(storage: Reader, id: string): Promise<MessageOperation | undefined> {
  return readParsed(storage, `message:${id}`, MessageOperation);
}

export async function requireMessage(storage: Reader, id: string): Promise<MessageOperation> {
  return reading(MessageOperation).parse(await storage.get<unknown>(`message:${id}`));
}

export async function hasMessage(storage: Reader, id: string): Promise<boolean> {
  return (await storage.get(`message:${id}`)) !== undefined;
}

async function writeMessage(storage: Writer, operation: MessageOperation) {
  await storage.put(`message:${operation.request.operationId}`, operation);
}

type Pointer = 'currentMessage' | 'currentCancellation';

async function readPointers(storage: Reader, key: Pointer): Promise<ConversationPointers['conversations']> {
  return (await readParsed(storage, key, ConversationPointers))?.conversations ?? {};
}

/** Points `conversationId` at `id`, or clears it, leaving every other conversation's pointer as it is. */
async function writePointer(tx: Reader & Writer, key: Pointer, conversationId: string, id: string | undefined) {
  const { [conversationId]: _replaced, ...others } = await readPointers(tx, key);
  const conversations = id === undefined ? others : { ...others, [conversationId]: id };

  await tx.put(key, ConversationPointers.parse({ conversations }));
}

/** The conversation's newest admitted message. */
export async function currentMessageId(storage: Reader, conversationId: string): Promise<string | undefined> {
  return (await readPointers(storage, 'currentMessage'))[conversationId];
}

// The primary's key is the one a session stored before it had threads.
const noticeKey = (thread: StoredThread) =>
  thread.kind === 'primary' ? 'pendingNotice' : `pendingNotice:${thread.id}`;

/** A notice for the thread's next admitted message, set when the session's sandbox is replaced. */
export async function readNotice(storage: Reader, conversationId: string): Promise<string | undefined> {
  const thread = threadOfConversation(await requireSession(storage), conversationId);

  return MessageOperation.shape.notice.parse(await storage.get<unknown>(noticeKey(thread)));
}

/**
 * One atomic write: the intent and its conversation's current-message pointer never disagree. Its thread's pending
 * notice moves into the intent.
 */
export async function admitMessage(storage: Pick<DurableObjectStorage, 'transaction'>, operation: MessageOperation) {
  await storage.transaction(async (tx) => {
    const { conversationId } = operation.receipt;
    await writeMessage(tx, operation);
    await writePointer(tx, 'currentMessage', conversationId, operation.request.operationId);

    if (operation.notice) await tx.delete(noticeKey(threadOfConversation(await requireSession(tx), conversationId)));
  });
}

/**
 * Binds the session to its replacement sandbox and queues the notice for every thread, atomically. The new sandbox has
 * no worktrees, so every thread works at its root again.
 */
export async function rebindWorkspace(
  storage: Pick<DurableObjectStorage, 'transaction'>,
  workspaceId: StoredSession['workspace']['id'],
  notice: string,
) {
  await storage.transaction(async (tx) => {
    const session = await requireSession(tx);

    // A concurrent message may have bound it already, and its notice may be delivered by now. Bind once.
    if (session.workspace.id === workspaceId) return;
    const threads = session.threads.map((thread) => ({ ...thread, cwd: null, worktree: null }));
    await writeSession(tx, { ...session, workspace: { ...session.workspace, id: workspaceId }, threads });

    for (const thread of threads) await tx.put(noticeKey(thread), notice);
  });
}

/**
 * Confirms an admitted intent. The user's first message to the primary thread titles it if it has no title yet; a
 * rename sticks.
 */
export async function acceptMessage(storage: Pick<DurableObjectStorage, 'transaction'>, operation: MessageOperation) {
  await storage.transaction(async (tx) => {
    await writeMessage(tx, { ...operation, state: 'accepted' });

    if (operation.source !== 'user') return;
    const thread = threadOfConversation(await requireSession(tx), operation.receipt.conversationId);

    if (thread.kind === 'primary' && thread.title === null)
      await updateThread(tx, thread.id, (primary) => ({ ...primary, title: sessionTitle(operation.request.text) }));
  });
}

/** Undo a refused admission atomically, restoring its conversation's previous current-message pointer. */
export async function withdrawMessage(
  storage: Pick<DurableObjectStorage, 'transaction'>,
  operation: MessageOperation,
  previous: string | undefined,
) {
  const id = operation.request.operationId;

  await storage.transaction(async (tx) => {
    await tx.delete(`message:${id}`);
    await writePointer(tx, 'currentMessage', operation.receipt.conversationId, previous === id ? undefined : previous);
  });
}

export async function readCancellation(storage: Reader, id: string): Promise<CancelOperation | undefined> {
  return readParsed(storage, `cancel:${id}`, CancelOperation);
}

export async function hasCancellation(storage: Reader, id: string): Promise<boolean> {
  return (await storage.get(`cancel:${id}`)) !== undefined;
}

export async function writeCancellation(storage: Writer, operation: CancelOperation) {
  await storage.put(`cancel:${operation.request.operationId}`, operation);
}

/** One atomic write: the intent and its conversation's current-cancellation pointer never disagree. */
export async function admitCancellationIntent(
  storage: Pick<DurableObjectStorage, 'transaction'>,
  operation: CancelOperation,
) {
  await storage.transaction(async (tx) => {
    await writeCancellation(tx, operation);
    await writePointer(tx, 'currentCancellation', operation.receipt.conversationId, operation.request.operationId);
  });
}

/** The conversation's latest admitted cancellation; a dangling pointer is corruption and throws. */
export async function currentCancellation(
  storage: Reader,
  conversationId: string,
): Promise<CancelOperation | undefined> {
  const id = (await readPointers(storage, 'currentCancellation'))[conversationId];

  if (id === undefined) return undefined;

  return reading(CancelOperation).parse(await storage.get<unknown>(`cancel:${id}`));
}

export async function readRewind(storage: Reader, id: string): Promise<RewindOperation | undefined> {
  return readParsed(storage, `rewind:${id}`, RewindOperation);
}

export async function hasRewind(storage: Reader, id: string): Promise<boolean> {
  return (await storage.get(`rewind:${id}`)) !== undefined;
}

/** Called inside the transaction that moves the session to the fork, so a receipt exists exactly when the move does. */
export async function writeRewind(tx: Writer, operation: RewindOperation) {
  await tx.put(`rewind:${operation.request.operationId}`, RewindOperation.parse(operation));
}
