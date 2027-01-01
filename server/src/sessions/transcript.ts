import {
  ContentBlock,
  Entry,
  HISTORY_PAGE_LIMIT,
  HistoryResponse,
  LiveState,
  type PageQuery,
  type Session,
  SessionId,
  Snapshot,
  SNAPSHOT_TOOLS_LIMIT,
  ToolActivity,
} from '@cloud-swe/protocol';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { z } from 'zod';

import { toolImages } from '../attachments/image-refs.ts';
import { type OpenCommandOperation, openCommands } from '../commands/records.ts';
import { UNRESOLVED } from '../commands/state.ts';
import {
  type CallRef,
  callKey,
  type Entry as StoredEntry,
  isAssistant,
  toolCalls,
  type ToolResult,
} from '../harness/entries.ts';
import type { Live, LiveCall } from '../harness/live.ts';
import type { Transcript } from '../harness/store.ts';
import { innerCall } from '../harness/tool-call.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import type { SessionHost } from './session-host.ts';

type ToolOutcome = ToolActivity['outcome'];

type Host = Pick<SessionHost, 'store' | 'transcript' | 'inputs' | 'live'>;

// A history cursor: bound to one conversation, so it is refused on another.
const HistoryPosition = z.strictObject({
  sessionId: SessionId,
  conversationId: z.int().positive(),
  before: z.int().positive(),
});

type HistoryPosition = z.infer<typeof HistoryPosition>;

const encodePosition = (position: z.input<typeof HistoryPosition>) =>
  btoa(JSON.stringify(HistoryPosition.parse(position)));

/** The entry a cursor resumes before, if it was made for this conversation of this session. */
function decodePosition(cursor: string, sessionId: string, conversationId: number): number | undefined {
  try {
    const position: HistoryPosition = HistoryPosition.parse(JSON.parse(atob(cursor)));

    return position.sessionId === sessionId && position.conversationId === conversationId ? position.before : undefined;
  } catch {
    return undefined;
  }
}

// pi-ai writes this in place of thinking the provider redacted. It says nothing to a reader.
const REDACTED_REASONING = '[Reasoning redacted]';

function shownBlock(block: AssistantMessage['content'][number]) {
  switch (block.type) {
    case 'text':
      return { kind: 'text', text: block.text };
    case 'thinking':
      return { kind: 'reasoning', text: block.thinking.replaceAll(REDACTED_REASONING, '') };
    case 'toolCall': {
      const { id, name, arguments: args } = innerCall(block);

      return { kind: 'tool_call', toolCallId: id, name, arguments: args };
    }
  }
}

/** What a client shows of an answer. A block it can't take, such as one with an unusable tool name, is left out. */
const contentOf = (content: AssistantMessage['content']): ContentBlock[] =>
  content.flatMap((block) => {
    const parsed = ContentBlock.safeParse(shownBlock(block));

    return parsed.success ? [parsed.data] : [];
  });

/** How a call stands whose command in the sandbox can't be accounted for. It comes before the call's own result. */
function remoteOutcome({ record }: OpenCommandOperation): ToolOutcome | undefined {
  if (record.kind !== 'uncertain' && record.stoppedBy === null) return undefined;

  return {
    kind: 'uncertain',
    operationId: record.identity.operationId,
    reason: record.kind === 'uncertain' ? UNRESOLVED : 'Remote command interruption is not confirmed',
    output: record.output,
  };
}

function resultOutcome({ content, isError, diagnostics }: ToolResult): ToolOutcome {
  const output = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
  const reason = diagnostics.find(({ severity }) => severity === 'error');

  if (reason?.code === 'aborted' || reason?.code === 'interrupted')
    return { kind: 'interrupted', reason: reason.message, output };

  // A tool that threw says why in a diagnostic, and one that answered with a failure in its output.
  return isError
    ? { kind: 'failed', message: reason?.message || 'Tool failed', output }
    : { kind: 'succeeded', output };
}

/** The conversation's open commands, by the call that started each. */
function conversationCommands({ store, inputs }: Pick<Host, 'store' | 'inputs'>, conversation: number) {
  const commands = openCommands(store).filter(
    ({ messageOperationId }) => inputs.find(messageOperationId)?.conversationId === conversation,
  );

  return new Map(commands.map((command) => [callKey(command.call), command]));
}

type Commands = ReturnType<typeof conversationCommands>;

const remoteOf = (commands: Commands, ref: CallRef): ToolOutcome | undefined => {
  const command = commands.get(callKey(ref));

  return command && remoteOutcome(command);
};

/** What the model passed to a call, from the answer that made it. */
function argumentsOf(answer: StoredEntry | undefined, { callId }: CallRef): ToolActivity['arguments'] {
  const asked = answer && isAssistant(answer) ? toolCalls(answer.message).find(({ id }) => id === callId) : undefined;

  return asked ? z.record(z.string(), z.json()).parse(asked.arguments) : null;
}

type View = { transcript: Transcript; conversation: number; commands: Commands };

function projectEntry(entry: StoredEntry, answerOf: (ref: CallRef) => StoredEntry | undefined, commands: Commands) {
  const fields = { id: String(entry.id), createdAt: entry.createdAt };

  switch (entry.kind) {
    case 'notice':
      return Entry.parse({ ...fields, kind: 'notice' });
    case 'compaction':
      return Entry.parse({ ...fields, kind: 'compaction' });
    case 'user': {
      const { from, text, attachments, operationId, steered } = entry.user;

      return Entry.parse({
        ...fields,
        kind: 'message',
        role: 'user',
        content: [
          ...(text || attachments.length === 0 ? [{ kind: 'text', text }] : []),
          ...attachments.map((attachment) => ({ kind: 'attachment', attachment })),
        ],
        status: 'committed',
        from,
        sent: { operationId, steered },
      });
    }
    case 'assistant':
      return Entry.parse({
        ...fields,
        kind: 'message',
        role: 'assistant',
        content: contentOf(entry.message.content),
        status: entry.message.stopReason === 'aborted' ? 'interrupted' : 'committed',
      });
    case 'tool_result': {
      const { call, result } = entry;

      return Entry.parse({
        ...fields,
        kind: 'tool',
        toolCallId: call.callId,
        name: result.toolName,
        arguments: argumentsOf(answerOf(call), call),
        outcome: remoteOf(commands, call) ?? resultOutcome(result),
        details: result.details,
        structuredOutput: result.structuredOutput,
        images: toolImages(result),
      });
    }
  }
}

/**
 * Entries as clients see them. One that a client can't be shown, such as an answer without any content, becomes a notice,
 * so nothing a model writes can fail a snapshot, a history page or a stream.
 */
function project({ transcript, conversation, commands }: View, entries: readonly StoredEntry[]): Entry[] {
  const known = new Map(entries.map((entry) => [entry.id, entry]));

  // The answer that made a call can be on the page before.
  const answerOf = ({ entryId }: CallRef) => {
    const answer = known.get(entryId) ?? transcript.entry(conversation, entryId);
    if (answer) known.set(entryId, answer);

    return answer;
  };

  return entries.map((entry) => {
    try {
      return projectEntry(entry, answerOf, commands);
    } catch {
      return Entry.parse({ id: String(entry.id), createdAt: entry.createdAt, kind: 'notice' });
    }
  });
}

/** A page of the conversation's entries, newest page first, each page in transcript order. */
export function history(
  host: Omit<Host, 'live'>,
  conversation: number,
  { cursor, limit }: PageQuery,
): Result<Snapshot['history']> {
  const { store, transcript } = host;
  const before = cursor === undefined ? undefined : decodePosition(cursor, store.id, conversation);

  if (cursor !== undefined && before === undefined) return failure('invalid_cursor');
  const found = transcript.entries(conversation, { before, limit: limit + 1, newestFirst: true });
  const page = found.slice(0, limit).reverse();
  const [oldest] = page;
  const view = { transcript, conversation, commands: conversationCommands(host, conversation) };

  return success(
    HistoryResponse.parse({
      entries: project(view, page),
      nextCursor:
        oldest && found.length > limit
          ? encodePosition({ sessionId: store.id, conversationId: conversation, before: oldest.id })
          : null,
    }),
  );
}

/**
 * How much of the transcript a stream keeps: at least two history pages, so that an entry a resuming client names a whole
 * page back is in it.
 */
const WINDOW = { min: 2 * HISTORY_PAGE_LIMIT, max: 3 * HISTORY_PAGE_LIMIT };

/** The newest entries of a conversation, kept between a stream's frames so that each reads only what is new. */
export class TranscriptWindow {
  readonly #transcript: Transcript;
  readonly #conversation: number;
  #entries: readonly StoredEntry[] = [];

  constructor(transcript: Transcript, conversation: number) {
    this.#transcript = transcript;
    this.#conversation = conversation;
  }

  read(): readonly StoredEntry[] {
    const newest = this.#entries.at(-1);

    const fresh = this.#transcript
      .entries(this.#conversation, { after: newest?.id, limit: WINDOW.max, newestFirst: true })
      .reverse();

    const entries = [...this.#entries, ...fresh];
    this.#entries = entries.length > WINDOW.max ? entries.slice(-WINDOW.min) : entries;

    return this.#entries;
  }
}

/** A call as clients see it, or none when they can't take it, such as one with an unusable tool name. */
function activity(shown: unknown): ToolActivity[] {
  const parsed = ToolActivity.safeParse(shown);

  return parsed.success ? [parsed.data] : [];
}

/** The calls being made: those running, those of the answer being written, and commands that outlived their call. */
function liveTools(calls: readonly LiveCall[], message: ContentBlock[], commands: Commands): ToolActivity[] {
  const running = calls.flatMap(({ ref, name, arguments: args, output, details }) =>
    activity({
      toolCallId: ref.callId,
      name,
      arguments: args,
      outcome: remoteOf(commands, ref) ?? { kind: 'running', output },
      details,
    }),
  );

  const asked = message.flatMap((block) =>
    block.kind === 'tool_call'
      ? activity({
          toolCallId: block.toolCallId,
          name: block.name,
          arguments: block.arguments,
          outcome: { kind: 'pending' },
        })
      : [],
  );

  const outlived = [...commands]
    .filter(([key]) => !calls.some(({ ref }) => callKey(ref) === key))
    .flatMap(([, command]) =>
      activity({
        toolCallId: command.call.callId,
        name: 'bash',
        arguments: null,
        outcome: remoteOutcome(command) ?? {
          kind: 'uncertain',
          operationId: command.record.identity.operationId,
          reason: 'Remote work outlived its tool call',
          output: command.record.output,
        },
      }),
    );

  return [...running, ...asked, ...outlived];
}

function liveState(live: Live, isActive: boolean, commands: Commands): LiveState {
  // Only the active conversation runs. A command may have been started from another.
  const message = isActive ? live.message : undefined;
  const content = contentOf(message?.content ?? []);

  const tools = liveTools(isActive ? live.calls : [], content, commands);

  return LiveState.parse({
    message: message && content.length > 0 ? { createdAt: new Date(message.timestamp).toISOString(), content } : null,
    tools: tools.slice(0, SNAPSHOT_TOOLS_LIMIT),
    toolsTruncated: tools.length > SNAPSHOT_TOOLS_LIMIT,
  });
}

/** What a conversation's snapshot and stream events are made from, read once per frame. */
export type ConversationState = {
  /** The newest entries in ID order, as many as a window holds. */
  entries: readonly StoredEntry[];
  /** Describes the active conversation, whichever this is. */
  session: Session;
  live: LiveState;
  /** Each call's unresolved remote outcome, as JSON: it overrides the call's result until it resolves. */
  remote: ReadonlyMap<string, string>;
  project: (entries: readonly StoredEntry[]) => Entry[];
  snapshot: () => Snapshot;
};

export function conversationState(
  host: Host,
  session: Session,
  conversation: number,
  entries: readonly StoredEntry[],
): ConversationState {
  const { store, transcript } = host;
  const commands = conversationCommands(host, conversation);
  const view = { transcript, conversation, commands };
  const live = liveState(host.live, session.activeConversationId === String(conversation), commands);

  const remote = new Map(
    [...commands].flatMap(([key, command]) => {
      const outcome = remoteOutcome(command);

      return outcome ? [[key, JSON.stringify(outcome)] as const] : [];
    }),
  );

  // Older entries, those before a compaction too, come from history pages.
  const snapshot = () => {
    const tail = entries.slice(-HISTORY_PAGE_LIMIT);
    const [first] = tail;
    const hasOlder = first && transcript.entries(conversation, { before: first.id, limit: 1 }).length > 0;

    return Snapshot.parse({
      conversationId: String(conversation),
      session,
      history: {
        entries: project(view, tail),
        nextCursor: hasOlder
          ? encodePosition({ sessionId: store.id, conversationId: conversation, before: first.id })
          : null,
      },
      live,
    });
  };

  return { entries, session, live, remote, project: (some) => project(view, some), snapshot };
}
