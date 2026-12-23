import {
  Entry,
  HISTORY_PAGE_LIMIT,
  SNAPSHOT_TOOLS_LIMIT,
  HistoryResponse,
  LiveState,
  type PageQuery,
  type SentMessage,
  type Session,
  Snapshot,
  ToolActivity,
  SessionId,
} from '@cloud-swe/protocol';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import {
  type Conversation,
  type ConversationView,
  type Cursor,
  type EntryRecord,
  LiveDoc,
  NestedCallDoc,
} from '@earendil-works/pi-durable';
import { z } from 'zod';

import type { OpenCommandOperation } from '../commands/records.ts';
import type { LocalPiHarness } from '../core/pi-harness.ts';
import {
  NativeCodemodeDetails,
  NativeContent,
  type NativeDiagnostic,
  NativeLive,
  NativeNestedResult,
  NativeNestedText,
  NativeToolData,
  NativeToolResult,
} from '../core/pi-records.ts';
import { imageBlocks, imageReplacer, toolImages } from '../images/image-refs.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { copyJson } from '../lib/json.ts';
import { isModelOnly, NOTICE_KIND } from './notice.ts';
import { sentMessages } from './sent.ts';

// A history cursor: bound to one conversation, so it is refused on another.
export const HistoryPosition = z.strictObject({
  sessionId: SessionId,
  conversationId: z.string(),
  native: z.strictObject({
    after: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    order: z.literal('descending'),
  }),
});

export type HistoryPosition = z.infer<typeof HistoryPosition>;

/** Each tool call's arguments, by call ID, from records in ID order. A call ID can come again in a later message. */
function toolArguments(records: readonly EntryRecord[]) {
  const argumentsByCall = new Map<string, Array<{ entryId: number; arguments: ToolActivity['arguments'] }>>();

  for (const record of records) {
    for (const message of record.model ?? []) {
      if (message.role !== 'assistant') continue;

      for (const block of NativeContent.parse(message.content)) {
        if (block.kind === 'tool_call') {
          const previous = argumentsByCall.get(block.toolCallId) ?? [];
          previous.push({ entryId: Number(record.id), arguments: block.arguments });
          argumentsByCall.set(block.toolCallId, previous);
        }
      }
    }
  }

  return argumentsByCall;
}

function remoteOutcome(command: OpenCommandOperation | undefined): ToolActivity['outcome'] | undefined {
  if (!command || (command.record.kind !== 'uncertain' && !command.record.cancelRequested)) return undefined;

  return {
    kind: 'uncertain',
    operationId: command.record.identity.operationId,
    reason:
      command.record.kind === 'uncertain' ? command.record.reason : 'Remote command interruption is not confirmed',
    output: command.record.output,
  };
}

function resultOutcome(
  isError: boolean,
  output: string | null,
  diagnostics: readonly NativeDiagnostic[],
): ToolActivity['outcome'] {
  const failure = diagnostics.find((diagnostic) => diagnostic.severity === 'error');

  if (failure?.code && ['aborted', 'interrupted', 'abandoned'].includes(failure.code)) {
    return { kind: 'interrupted', reason: failure.message, output: output ?? undefined };
  }

  if (isError) return { kind: 'failed', message: failure?.message || 'Tool failed', output: output ?? undefined };

  return { kind: 'succeeded', output };
}

function nestedSummary(name: string, details: ToolActivity['details']) {
  if (name !== 'codemode') return [];
  const parsed = NativeCodemodeDetails.safeParse(details);

  if (!parsed.success) return [];
  const statuses = { running: 'running', ok: 'succeeded', error: 'failed', cancelled: 'interrupted' };

  return parsed.data.calls.map((call) => ({
    localId: call.id,
    name: call.name,
    argumentsPreview: call.args,
    status: statuses[call.status],
    durationMs: call.durationMs,
    error: call.error,
  }));
}

function toolResultEntry(
  record: EntryRecord,
  argumentsByCall: ReturnType<typeof toolArguments>,
  commands: readonly OpenCommandOperation[],
): Entry | undefined {
  const native = record.model?.length === 1 ? record.model[0] : undefined;
  const parsed = NativeToolResult.safeParse(native);

  if (!parsed.success) return undefined;
  const message = parsed.data;

  const output = message.content
    .filter((block) => block.kind === 'text')
    .map((block) => block.text)
    .join('\n');

  const diagnostics = NativeToolData.safeParse(record.data);
  const command = commands.find((operation) => operation.nativeTaskId === record.byTaskId);
  const shown = toolImages({ ...message, content: native?.content });

  return Entry.parse({
    id: String(record.id),
    createdAt: new Date(message.timestamp).toISOString(),
    kind: 'tool',
    toolCallId: message.toolCallId,
    name: message.toolName,
    taskId: record.byTaskId === undefined ? null : String(record.byTaskId),
    arguments:
      argumentsByCall.get(message.toolCallId)?.findLast((call) => call.entryId < Number(record.id))?.arguments ?? null,
    outcome:
      remoteOutcome(command) ??
      resultOutcome(message.isError, output, diagnostics.success ? diagnostics.data.diagnostics : []),
    details: shown.details,
    structuredOutput: shown.structuredOutput,
    nestedCalls: nestedSummary(message.toolName, message.details),
    images: shown.images,
  });
}

type Live = ReturnType<typeof NativeLive.parse>;

type Slot = NonNullable<Live['nestedTools']>[number];

/** How a live call stands without a committed entry; `result` is a finished nested call's own. */
function slotOutcome(
  slot: Pick<Slot, 'status' | 'output' | 'summary'>,
  result: NativeNestedResult | undefined,
): ToolActivity['outcome'] {
  if (slot.status === 'pending') return { kind: 'pending' };

  if (slot.status !== 'done') return { kind: 'running', output: slot.output };

  if (result) {
    const text = NativeNestedText.safeParse(result.structuredOutput);

    return resultOutcome(result.isError, text.success ? text.data : null, result.diagnostics);
  }

  if (!slot.summary) return { kind: 'unavailable', reason: 'Native tool ended without a readable result' };

  return slot.summary.isError
    ? { kind: 'failed', message: slot.summary.error || 'Nested tool failed', output: slot.output }
    : { kind: 'succeeded', output: slot.output ?? null };
}

/** The results of a conversation's finished nested calls among `callIds`, while their caller still runs. */
async function nestedResults(harness: LocalPiHarness, conversationId: string, callIds: ReadonlySet<string>) {
  const results = new Map<string, NativeNestedResult>();

  if (callIds.size === 0) return results;
  const pi = await harness.pi();
  const conversation = await harness.requireConversation(conversationId);
  const live = await pi.snapshot(LiveDoc, conversation.id, BG);

  // Use native typed parent IDs, never cast an unvalidated JSON number to a Pi TaskId.
  for (const slot of live?.nestedTools ?? []) {
    if (!callIds.has(slot.callId) || slot.status !== 'done') continue;
    const key = slot.callId.slice(slot.parentCallId.length + 1);
    const state = await pi.snapshot(NestedCallDoc, slot.parentTaskId, key, BG);

    if (state?.result) results.set(slot.callId, NativeNestedResult.parse(state.result));
  }

  return results;
}

async function liveTools(
  harness: LocalPiHarness,
  conversationId: string,
  view: ConversationView,
  live: Live,
  argumentsByCall: ReturnType<typeof toolArguments>,
  commands: readonly OpenCommandOperation[],
  projectOne: (record: EntryRecord) => Entry,
) {
  const committedEntry = (id: number | undefined) => {
    const record = id === undefined ? undefined : view.entries.find((entry) => Number(entry.id) === id);

    const entry = record && projectOne(record);

    return entry?.kind === 'tool' ? entry : undefined;
  };

  const remoteOf = (taskId: number | undefined) =>
    remoteOutcome(commands.find((operation) => operation.nativeTaskId === taskId));

  const activities: ToolActivity[] = (live.tools ?? []).map((slot) => {
    const committed = committedEntry(slot.entry);

    return ToolActivity.parse({
      toolCallId: slot.callId,
      taskId: slot.taskId === undefined ? null : String(slot.taskId),
      name: slot.name,
      arguments: argumentsByCall.get(slot.callId)?.at(-1)?.arguments ?? null,
      outcome: remoteOf(slot.taskId) ?? committed?.outcome ?? slotOutcome(slot, undefined),
      details: committed?.details ?? toolImages({ details: slot.details }).details,
      structuredOutput: committed?.structuredOutput,
      nestedCalls: committed?.nestedCalls,
      images: committed?.images,
    });
  });

  const nested = live.nestedTools ?? [];

  const results = await nestedResults(
    harness,
    conversationId,
    new Set(nested.filter((slot) => slot.status === 'done').map((slot) => slot.callId)),
  );

  // The calls of the scripts still running. They have no entries: a finished one's result is in Pi's own record of it.
  for (const slot of nested) {
    const result = results.get(slot.callId);
    // A result without details keeps the last ones the call reported.
    const shown = toolImages({ details: slot.details, ...result });

    activities.push(
      ToolActivity.parse({
        toolCallId: slot.callId,
        parentToolCallId: slot.parentCallId,
        taskId: String(slot.taskId),
        name: slot.name,
        arguments: slot.arguments,
        outcome: remoteOf(slot.taskId) ?? slotOutcome(slot, result),
        details: shown.details,
        structuredOutput: shown.structuredOutput,
        images: shown.images,
      }),
    );
  }

  for (const block of live.generation?.message?.content ?? []) {
    if (block.kind !== 'tool_call' || activities.some((activity) => activity.toolCallId === block.toolCallId)) continue;
    activities.push(
      ToolActivity.parse({
        toolCallId: block.toolCallId,
        name: block.name,
        arguments: block.arguments,
        outcome: { kind: 'pending' },
      }),
    );
  }

  for (const command of commands) {
    if (activities.some((activity) => activity.taskId === String(command.nativeTaskId))) continue;
    activities.push(
      ToolActivity.parse({
        toolCallId: command.toolCallId,
        parentToolCallId: command.parentToolCallId,
        taskId: String(command.nativeTaskId),
        name: 'bash',
        arguments: null,
        outcome: remoteOutcome(command) ?? {
          kind: 'uncertain',
          operationId: command.record.identity.operationId,
          reason: 'Remote work outlived its native invocation',
          output: command.record.output,
        },
      }),
    );
  }

  return activities;
}

// The notice is for the model. Clients see that something happened, never the notice text as a user message.
const visible = (record: EntryRecord): EntryRecord =>
  record.kind === NOTICE_KIND ? { ...record, model: undefined } : record;

// No image data leaves the server in a record: the projected message names its attachment instead.
const plain = (record: EntryRecord) => copyJson<NonNullable<Entry['native']>>(record, imageReplacer());

/** A record as Pi stores it: one that is neither a message nor a tool result, or that can't be read as either. */
const rawEntry = (record: EntryRecord, createdAt: string) =>
  Entry.parse({ id: String(record.id), createdAt, kind: 'native', nativeKind: record.kind, payload: plain(record) });

// Entries carry no raw `native` record; paginated history adds it, snapshots and SSE frames stay small.
function projectRecord(
  session: Session,
  record: EntryRecord,
  args: ReturnType<typeof toolArguments>,
  commands: readonly OpenCommandOperation[],
  sent: ReadonlyMap<number, SentMessage>,
): Entry {
  const tool = toolResultEntry(record, args, commands);

  if (tool) return tool;
  const message = record.model?.length === 1 ? record.model[0] : undefined;
  const createdAt = message ? new Date(message.timestamp).toISOString() : session.createdAt;
  const content = message ? [...NativeContent.parse(message.content), ...imageBlocks(record)] : [];

  if (
    message &&
    !isModelOnly(record) &&
    (message.role === 'user' || message.role === 'assistant') &&
    content.length > 0
  ) {
    return Entry.parse({
      id: String(record.id),
      createdAt,
      kind: 'message',
      role: message.role,
      content,
      status: message.role === 'assistant' && message.stopReason === 'aborted' ? 'interrupted' : 'committed',
      sent: message.role === 'user' ? sent.get(Number(record.id)) : undefined,
    });
  }

  return rawEntry(record, createdAt);
}

/**
 * Every view's projection of one record. A record the projection can't read (a bad timestamp, a shape the strict entry
 * refuses) is shown as its raw native record, so no Pi content can fail a snapshot, history page or stream.
 */
function project(...args: Parameters<typeof projectRecord>): Entry {
  try {
    return projectRecord(...args);
  } catch {
    const [session, record] = args;

    return rawEntry(record, session.createdAt);
  }
}

function encodePosition(session: Session, conversationId: string, native: Cursor) {
  return btoa(JSON.stringify(HistoryPosition.parse({ sessionId: session.id, conversationId, native })));
}

/** Where a cursor resumes, if it was made for this conversation of this session. */
function decodePosition(session: Session, conversationId: string, cursor: string) {
  try {
    const position = HistoryPosition.parse(JSON.parse(atob(cursor)));

    return position.sessionId === session.id && position.conversationId === conversationId
      ? position.native
      : undefined;
  } catch {
    return undefined;
  }
}

/** The records before an entry, newest first: one page, which reaches past any realistic run of inputs and notes. */
const earlierRecords = (conversation: Conversation) => async (before: number) =>
  (await conversation.entries({ order: 'descending' }, HISTORY_PAGE_LIMIT, { after: before, order: 'descending' }, BG))
    .items;

/** A page of the conversation's committed entries, newest page first, each page in transcript order. */
export async function history(
  harness: LocalPiHarness,
  session: Session,
  conversationId: string,
  query: PageQuery,
  commands: readonly OpenCommandOperation[],
): Promise<Result<Snapshot['history']>> {
  const native = query.cursor === undefined ? undefined : decodePosition(session, conversationId, query.cursor);

  if (query.cursor !== undefined && native === undefined) return failure('invalid_cursor');

  const conversation = await harness.requireConversation(conversationId);
  const page = await conversation.entries({ order: 'descending' }, query.limit, native, BG);

  const records = page.items.toReversed().map(visible);
  const sent = await sentMessages(records, earlierRecords(conversation));

  const projectAll = (args: ReturnType<typeof toolArguments>) =>
    records.map((record) => ({ ...project(session, record, args, commands, sent), native: plain(record) }));

  let entries = projectAll(toolArguments(records));

  // A tool result's call is in the assistant message just before it, which may be on the next (older) page.
  // One extra page covers any realistic parallel-call fan-out; a call beyond it stays truthfully null.
  if (page.next && entries.some((entry) => entry.kind === 'tool' && entry.arguments === null)) {
    const older = await conversation.entries({ order: 'descending' }, HISTORY_PAGE_LIMIT, page.next, BG);

    entries = projectAll(toolArguments([...older.items.toReversed(), ...records]));
  }

  return success(
    HistoryResponse.parse({
      entries,
      nextCursor: page.next ? encodePosition(session, conversationId, page.next) : null,
    }),
  );
}

/** What a conversation's snapshot and stream events are made from, read once per frame from Pi's view of it. */
export type ConversationState = {
  /** The newest committed entries in ID order, as many as STREAM_WINDOW holds, with compaction and reset markers in place. */
  records: readonly EntryRecord[];
  /** Describes the active conversation, whichever this is. */
  session: Session;
  live: LiveState;
  /** Each tool task's unresolved remote outcome, as JSON: it overrides the task's committed result until it resolves. */
  remote: ReadonlyMap<number, string>;
  project: (records: readonly EntryRecord[]) => Entry[];
  snapshot: () => Snapshot;
};

export async function conversationState(
  harness: LocalPiHarness,
  session: Session,
  conversationId: string,
  view: ConversationView,
  commands: readonly OpenCommandOperation[],
): Promise<ConversationState> {
  const args = toolArguments(view.entries);
  const sent = await sentMessages(view.entries, earlierRecords(await harness.requireConversation(conversationId)));

  const projectOne = (record: EntryRecord) => project(session, visible(record), args, commands, sent);
  const projectAll = (records: readonly EntryRecord[]) => records.map(projectOne);

  const parsed = NativeLive.safeParse(view.docs['pi.live']);
  const native = parsed.success ? parsed.data : {};
  const message = native.generation?.message;

  const tools = await liveTools(harness, conversationId, view, native, args, commands, projectOne);

  const live = LiveState.parse({
    message:
      message && message.content.length > 0
        ? { createdAt: new Date(message.timestamp).toISOString(), content: message.content }
        : null,
    tools: tools.slice(0, SNAPSHOT_TOOLS_LIMIT),
    toolsTruncated: tools.length > SNAPSHOT_TOOLS_LIMIT,
  });

  const remote = new Map(
    commands.flatMap((command) => {
      const outcome = remoteOutcome(command);

      return outcome ? [[command.nativeTaskId, JSON.stringify(outcome)] as const] : [];
    }),
  );

  // Older entries, before a compaction or reset too, come from history pages.
  const snapshot = () => {
    const tail = view.entries.slice(-HISTORY_PAGE_LIMIT);
    const first = tail[0];
    // The view names the entry before its window, and none when the window starts the conversation.
    const hasOlder = view.before !== undefined || view.entries.length > tail.length;

    return Snapshot.parse({
      conversationId,
      session,
      history: {
        entries: projectAll(tail),
        nextCursor:
          first && hasOlder
            ? encodePosition(session, conversationId, { after: Number(first.id), order: 'descending' })
            : null,
      },
      live,
    });
  };

  return { records: view.entries, session, live, remote, project: projectAll, snapshot };
}
