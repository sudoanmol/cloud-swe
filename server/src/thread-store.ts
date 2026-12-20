/**
 * Path: server/src/thread-store.ts
 * Used by: server/src/git/access.ts, server/src/prompts/index.ts, server/src/sandbox/{background,commands,egress,host}.ts, server/src/sessions/{attachments,cancellation,conversations,deletion,keep-alive,messages,projection,sandbox-reads,setup,summary,thread,title,workspace-ready}.ts, server/src/tools/{environment,secret-requests}.ts.
 * Purpose: The Thread DO's session, message-intent and cancellation storage keys and their parsing, in one place, with each conversation's unresolved-message and current-cancellation pointers.
 */

import { SessionTitle, sessionTitle } from '@cloud-swe/protocol';
import {
  CancelOperation,
  ConversationPointers,
  MessageOperation,
  RewindOperation,
  StoredSession,
} from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { type KvReader as Reader, type KvWriter as Writer, readParsed } from './storage.ts';

export async function readSession(storage: Reader): Promise<StoredSession | undefined> {
  return readParsed(storage, 'session', StoredSession);
}

export async function requireSession(storage: Reader): Promise<StoredSession> {
  return StoredSession.parse(await storage.get<unknown>('session'));
}

export async function writeSession(storage: Writer, session: z.input<typeof StoredSession>) {
  await storage.put('session', StoredSession.parse(session));
}

/** The session archived, keeping the first time on a repeat, or unarchived. */
const withArchive = (session: StoredSession, archived: boolean): StoredSession => ({
  ...session,
  archivedAt: archived ? (session.archivedAt ?? new Date().toISOString()) : null,
});

/** Renames, archives or unarchives the stored session; false when there is none. */
export async function changeSession(
  storage: Reader & Pick<DurableObjectStorage, 'put'>,
  change: { title?: string; archived?: boolean },
): Promise<boolean> {
  const saved = await readSession(storage);

  if (!saved) return false;
  // A rename ends the provisional title, so a model's title arriving later is dropped.
  const titled = change.title === undefined ? saved : { ...saved, title: change.title, titleFrom: null };
  await writeSession(storage, change.archived === undefined ? titled : withArchive(titled, change.archived));

  return true;
}

/** The first step of a teardown: from here on the Thread holds no session, and every route answers 404. */
export async function removeSession(storage: Pick<DurableObjectStorage, 'delete'>) {
  await storage.delete('session');
}

export async function readMessage(storage: Reader, id: string): Promise<MessageOperation | undefined> {
  return readParsed(storage, `message:${id}`, MessageOperation);
}

export async function requireMessage(storage: Reader, id: string): Promise<MessageOperation> {
  return MessageOperation.parse(await storage.get<unknown>(`message:${id}`));
}

export async function hasMessage(storage: Reader, id: string): Promise<boolean> {
  return (await storage.get(`message:${id}`)) !== undefined;
}

async function writeMessage(storage: Writer, operation: MessageOperation) {
  await storage.put(`message:${operation.request.operationId}`, MessageOperation.parse(operation));
}

type Pointer = 'unresolvedMessage' | 'currentCancellation';

async function readPointers(storage: Reader, key: Pointer): Promise<ConversationPointers['conversations']> {
  return (await readParsed(storage, key, ConversationPointers))?.conversations ?? {};
}

/** Points `conversationId` at `id`, or clears it, leaving every other conversation's pointer as it is. */
async function writePointer(tx: Reader & Writer, key: Pointer, conversationId: string, id: string | undefined) {
  const { [conversationId]: _replaced, ...others } = await readPointers(tx, key);
  const conversations = id === undefined ? others : { ...others, [conversationId]: id };

  await tx.put(key, ConversationPointers.parse({ conversations }));
}

/** Clears `key` for `conversationId` only when it currently points at `id`. */
async function clearPointerIf(tx: Reader & Writer, key: Pointer, conversationId: string, id: string) {
  const current = (await readPointers(tx, key))[conversationId];

  if (current === id) await writePointer(tx, key, conversationId, undefined);
}

/** The conversation's prepared message whose Pi admission is not yet confirmed, if any. */
export async function unresolvedMessageId(storage: Reader, conversationId: string): Promise<string | undefined> {
  return (await readPointers(storage, 'unresolvedMessage'))[conversationId];
}

/** A notice for the next admitted message, set when the session's sandbox is replaced. */
export async function readNotice(storage: Reader): Promise<string | undefined> {
  return MessageOperation.shape.notice.parse(await storage.get<unknown>('pendingNotice'));
}

/**
 * One atomic write: the intent and its conversation's current-message pointer never disagree. A pending notice moves
 * into the intent. A new message unarchives the session, before Pi has it, so an archived session holds no message
 * admitted since it was archived.
 */
export async function admitMessage(storage: Pick<DurableObjectStorage, 'transaction'>, operation: MessageOperation) {
  await storage.transaction(async (tx) => {
    await writeMessage(tx, operation);
    await writePointer(tx, 'unresolvedMessage', operation.receipt.conversationId, operation.request.operationId);

    if (operation.notice) await tx.delete('pendingNotice');
    const session = await requireSession(tx);

    if (session.archivedAt !== null) await writeSession(tx, withArchive(session, false));
  });
}

/** Binds the session to its replacement sandbox and queues the notice, atomically. */
export async function rebindWorkspace(
  storage: Pick<DurableObjectStorage, 'transaction'>,
  workspaceId: StoredSession['workspace']['id'],
  notice: string,
) {
  await storage.transaction(async (tx) => {
    const session = await requireSession(tx);

    // A concurrent message may have bound it already, and its notice may be delivered by now. Bind once.
    if (session.workspace.id === workspaceId) return;
    await writeSession(tx, { ...session, workspace: { ...session.workspace, id: workspaceId } });
    await tx.put('pendingNotice', notice);
  });
}

/**
 * Confirms an admitted intent. The first user message gives a session that has no title yet its provisional title,
 * that message's first line, and marks the message as the one a model titles.
 */
export async function acceptMessage(storage: Pick<DurableObjectStorage, 'transaction'>, operation: MessageOperation) {
  await storage.transaction(async (tx) => {
    await writeMessage(tx, { ...operation, state: 'accepted' });
    await clearPointerIf(tx, 'unresolvedMessage', operation.receipt.conversationId, operation.request.operationId);

    if (operation.followUp) return;
    const session = await requireSession(tx);

    if (session.title !== null) return;
    const titleFrom = operation.request.operationId;
    const title = sessionTitle(operation.request.text);
    await writeSession(tx, { ...session, title: title || null, titleFrom });
  });
}

/**
 * Stores a model's title for the message `from` names, only while the title is still that message's provisional one:
 * a rename, or an earlier model title, already ended it. True when it was stored; a title `SessionTitle` refuses throws.
 */
export async function nameSession(storage: Pick<DurableObjectStorage, 'transaction'>, from: string, title: string) {
  return storage.transaction(async (tx) => {
    const session = await readSession(tx);

    if (session?.titleFrom !== from) return false;
    await writeSession(tx, { ...session, title: SessionTitle.parse(title), titleFrom: null });

    return true;
  });
}

/** Undo a refused admission atomically, clearing the unresolved-message pointer if it points here. */
export async function withdrawMessage(storage: Pick<DurableObjectStorage, 'transaction'>, operation: MessageOperation) {
  const id = operation.request.operationId;

  await storage.transaction(async (tx) => {
    await tx.delete(`message:${id}`);
    await clearPointerIf(tx, 'unresolvedMessage', operation.receipt.conversationId, id);
  });
}

export async function readCancellation(storage: Reader, id: string): Promise<CancelOperation | undefined> {
  return readParsed(storage, `cancel:${id}`, CancelOperation);
}

export async function hasCancellation(storage: Reader, id: string): Promise<boolean> {
  return (await storage.get(`cancel:${id}`)) !== undefined;
}

export async function writeCancellation(storage: Writer, operation: CancelOperation) {
  await storage.put(`cancel:${operation.request.operationId}`, CancelOperation.parse(operation));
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

  return CancelOperation.parse(await storage.get<unknown>(`cancel:${id}`));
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
