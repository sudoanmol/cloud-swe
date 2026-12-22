/**
 * Path: server/src/pi-harness.ts
 * Used by: server/src/sandbox/host.ts, server/src/sessions/{cancellation,compaction,conversations,events,host,messages,models,notice,search,setup,tool-images,transcript}.ts.
 * Purpose: One session's Pi harness over its own SQLite file: opened on first use, reopened if Pi closes it, and the calls the session makes on it by conversation ID and operation ID.
 */

import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import {
  type Conversation,
  type ConversationId as PiConversationId,
  Harness,
  type HarnessOptions,
  type InputEntry,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Storage,
  type SubmissionRecord,
  type UserInput,
} from '@earendil-works/pi-durable';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';

/** The conversation every session starts on, as the session names it ("1"). */
export const FIRST_CONVERSATION = String(ROOT_CONVERSATION_ID);

/**
 * The number a client's string names, if it is Pi's own spelling of a positive ID. Pi reads any spelling of a number
 * ("01", "1e0") as the same conversation or entry; only its own addresses one.
 */
export function nativeId(text: string): number | undefined {
  const native = Number(text);

  return Number.isSafeInteger(native) && native >= 1 && String(native) === text ? native : undefined;
}

type Opened = { pi: Harness; storage: Storage };

/** A submission Pi has not settled yet, by the operation ID it was submitted under. */
type Pending = { operationId: string; status: 'queued' | 'running' };

type Submit = { operationId: string; whenBusy: 'reject' | 'steer' | 'followUp'; entry?: InputEntry };

export class LocalPiHarness {
  private readonly path: string;
  private readonly options: () => HarnessOptions;
  private readonly onOpen: (pi: Harness) => void;
  private opening: Promise<Opened> | undefined;
  // What `opening` came to, while it is open.
  private opened: Opened | undefined;
  // The last Pi to close, on its own (as a storage error makes it) or by `close`. The next waits for it, so two never
  // hold the same file.
  private lastClosed: Promise<unknown> = Promise.resolve();
  private ended = false;

  /** `onOpen` runs each time Pi opens, before any stored work resumes. */
  constructor(path: string, options: () => HarnessOptions, onOpen: (pi: Harness) => void = () => {}) {
    this.path = path;
    this.options = options;
    this.onOpen = onOpen;
  }

  /** Opens Pi if it isn't open. Work it had not finished when it last closed goes on. */
  private open(): Promise<Opened> {
    if (this.ended) return Promise.reject(new Error('The session is closed'));

    if (this.opening) return this.opening;
    const opening: Promise<Opened> = this.openPi(() => this.forget(opening));
    this.opening = opening;

    opening.then(
      (opened) => {
        if (this.opening === opening) this.opened = opened;
      },
      () => this.forget(opening),
    );

    return opening;
  }

  private forget(opening: Promise<Opened>) {
    if (this.opening !== opening) return;
    this.opening = undefined;
    this.opened = undefined;
  }

  private async openPi(onClose: () => void): Promise<Opened> {
    await this.lastClosed;
    const database = await openNodeSqliteDatabase(this.path);
    // As in db/state.ts, and for the same reason: each file refers to what the other holds, so neither may lose a commit.
    await database.exec('PRAGMA synchronous = FULL');
    const storage = await SqliteStorage.open(database, { prefix: 'pi_' });
    const pi = await Harness.open(storage, this.options(), BG);
    const { closed } = pi;

    pi.subscribeClose(() => {
      this.lastClosed = closed.catch(() => undefined);
      onClose();
    });

    this.onOpen(pi);
    pi.resume();

    return { pi, storage };
  }

  /**
   * Closes Pi's file unless it has work, now or at a later time; the next use opens it again. Handles to its
   * conversations die with it, so the caller makes sure nobody holds one. Returns whether it is closed.
   */
  rest(): boolean {
    if (!this.opening) return true;

    if (!this.opened) return false;
    const { pi } = this.opened;
    const { active, at } = pi.wake();

    if (active || at !== undefined) return false;
    this.opening = undefined;
    this.opened = undefined;
    this.lastClosed = pi.close(BG).catch(() => undefined);

    return true;
  }

  /** Stops Pi for good: a run in progress is cut off, and goes on when the session's file is next opened. */
  async close(): Promise<void> {
    this.ended = true;
    const opened = await this.opening?.catch(() => undefined);
    await opened?.pi.close(BG);
    await this.lastClosed;
  }

  async pi(): Promise<Harness> {
    return (await this.open()).pi;
  }

  /** Makes the session's first conversation, or finds it: Pi keeps it when a crash loses what came after. */
  async root(): Promise<Conversation> {
    return (await this.pi()).root(BG);
  }

  /**
   * Pi's handle on the conversation the session names `id` (Pi's own ID as a decimal string), or undefined when the
   * session has none with that ID. Never creates one.
   */
  async conversation(id: string): Promise<Conversation | undefined> {
    const native = nativeId(id);

    if (native === undefined) return undefined;

    // SAFETY: a positive safe integer is the shape of every Pi conversation ID, and Pi answers whether this one exists.
    return (await this.pi()).conversation(native as PiConversationId, BG);
  }

  /** As conversation, for one the session already refers to: a missing one is corruption. */
  async requireConversation(id: string): Promise<Conversation> {
    const conversation = await this.conversation(id);

    if (!conversation) throw new Error('Missing Pi conversation');

    return conversation;
  }

  /** The IDs of every conversation, forks and tools' own included. */
  async conversationIds(): Promise<PiConversationId[]> {
    const { storage } = await this.open();
    const ids: PiConversationId[] = [];
    let page = await storage.scanConversations({}, 100, undefined, BG);

    for (;;) {
      ids.push(...page.items.map(({ id }) => id));

      if (page.next === undefined) return ids;
      page = await storage.scanConversations({}, 100, page.next, BG);
    }
  }

  /** Whether a run is active in the conversation. */
  async busy(id: string): Promise<boolean> {
    const conversation = await this.requireConversation(id);

    return (await (await this.pi()).snapshot(LiveDoc, conversation.id, BG))?.run !== undefined;
  }

  /**
   * The conversation's inputs Pi has not settled, oldest first. Passive writes wait in the same queue: a notice, and the
   * summary of a compaction that ended while a run was going on.
   */
  async pending(conversationId: string): Promise<Pending[]> {
    const { submissions } = await (await this.pi()).inspect(BG);

    return submissions.flatMap(({ type, requestId, conversationId: owner, status }) => {
      if (type !== 'input' || requestId === undefined || String(owner) !== conversationId) return [];

      return [{ operationId: requestId, status: status === 'queued' ? ('queued' as const) : ('running' as const) }];
    });
  }

  /** The operation ID a submission was made under. */
  async operationId(submission: Parameters<Harness['submission']>[0]): Promise<string | undefined> {
    const { storage } = await this.open();

    return (await storage.submission(submission, BG))?.requestId;
  }

  /** The submission a conversation has under an operation ID. */
  async submission(conversationId: string, operationId: string): Promise<SubmissionRecord | undefined> {
    const conversation = await this.requireConversation(conversationId);
    const { storage } = await this.open();

    return storage.submissionByRequest(conversation.id, operationId, BG);
  }

  /**
   * The input Pi placed last in the conversation: the newest run's. Admission order is not run order, since a steer
   * joins the run going on while a follow-up admitted before it waits for the next, and an input taken back while it
   * waited was never placed, so it has no entry. Entry IDs only grow, so the highest one is the newest placed.
   */
  async lastPlaced(conversationId: string): Promise<SubmissionRecord | undefined> {
    const conversation = await this.requireConversation(conversationId);
    const { storage } = await this.open();
    let newest: SubmissionRecord | undefined;
    let page = await storage.scanSubmissions({ conversationId: conversation.id }, 100, undefined, BG);

    for (;;) {
      // A passive write is never an input someone sent.
      for (const item of page.items)
        if (item.type === 'input' && item.entry !== undefined && Number(item.entry) > Number(newest?.entry ?? -1))
          newest = item;

      if (page.next === undefined) return newest;
      page = await storage.scanSubmissions({ conversationId: conversation.id }, 100, page.next, BG);
    }
  }

  /** Submits input once per operation ID: a repeat finds the first. Resolves once Pi has stored it, before it runs. */
  async submit(conversationId: string, content: UserInput, { operationId, whenBusy, entry }: Submit): Promise<void> {
    const conversation = await this.requireConversation(conversationId);

    await conversation.submit(
      { type: 'input', content, whenBusy, requestId: operationId, ...(entry && { entry }) },
      BG,
    );
  }

  /** Stops the conversation's run and withdraws its queued inputs. Resolves once it is idle. */
  async abort(conversationId: string): Promise<void> {
    await (await this.requireConversation(conversationId)).abort(BG);
  }
}
