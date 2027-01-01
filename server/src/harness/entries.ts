import { OperationId } from '@cloud-swe/protocol';
import { Attachment } from '@cloud-swe/protocol/attachments';
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ToolCall,
  ToolResultMessage,
  Usage,
} from '@earendil-works/pi-ai';
import { z } from 'zod';

import { attachedLines, saidOrNamed } from './attached.ts';
import { asRead, Sender } from './said.ts';
import { innerCall, through } from './tool-call.ts';

// Stands in for an image's bytes in the transcript, in front of its attachment's ID. Base64 has no colon.
const PREFIX = 'attachment:';

/** The data that stands in for an attachment's bytes. */
export const imageRef = (attachmentId: string) => PREFIX + attachmentId;

/** The attachment ID an image's data names, or undefined for the image's own bytes. */
export const attachmentOf = (data: string): string | undefined =>
  data.startsWith(PREFIX) ? data.slice(PREFIX.length) : undefined;

/** An image as a message to the model holds it: its bytes in base64, or a stand-in that names an attachment. */
export const ImageBlock = z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() });
const TextBlock = z.object({ type: z.literal('text'), text: z.string() });
const Content = z.array(z.union([TextBlock, ImageBlock]));

/** Something about a call that its output doesn't say. The model reads it under the output. */
const Diagnostic = z.object({
  severity: z.enum(['info', 'warn', 'error']),
  code: z.string().optional(),
  message: z.string(),
});

export type Diagnostic = z.infer<typeof Diagnostic>;

// `operationId` is the one it was admitted with. `steered` is set when it joined a run that was going on.
const UserContent = Sender.extend({
  text: z.string(),
  attachments: z.array(Attachment),
  operationId: OperationId,
  steered: z.boolean(),
});

// The `AGENTS.md` files that came with an entry, by their path in the sandbox. One without its text was the call's own:
// the call itself showed it.
const Instructions = z.array(z.object({ path: z.string(), text: z.string().optional() }));

export type Instructions = z.infer<typeof Instructions>;

const ToolResult = z.object({
  toolName: z.string(),
  content: Content,
  isError: z.boolean(),
  details: z.json().optional(),
  structuredOutput: z.json().optional(),
  diagnostics: z.array(Diagnostic),
  instructions: Instructions.optional(),
});

export type ToolResult = z.infer<typeof ToolResult>;

// Why a summary was made: the next request was near the model's limit, or the model refused one as too long.
const CompactionReason = z.enum(['threshold', 'overflow']);

export type CompactionReason = z.infer<typeof CompactionReason>;

// The entries from `firstKept` on stay as they are for the model; the summary stands for those before it. `told` is what
// the person wrote in those (kept-words.ts), as it was put together with the summary, so that it stays the same bytes.
const CompactionContent = z.object({
  summary: z.string(),
  told: z.string().optional(),
  firstKept: z.int(),
  reason: CompactionReason,
});

// `source` says what wrote it, such as a rewind. `instructions` and `skills` say what the model has from it, so that it
// is given only once.
const NoticeContent = z.object({
  text: z.string(),
  source: z.string(),
  instructions: Instructions.optional(),
  skills: z.array(z.string()).optional(),
});

export type Notice = z.infer<typeof NoticeContent>;

// Only the server writes these, from pi-ai's own values, so nothing but their outline is checked.
const AssistantContent = z.custom<AssistantMessage['content']>(Array.isArray);

type AssistantMeta = Omit<AssistantMessage, 'role' | 'content' | 'usage'>;

const AssistantMeta = z.custom<AssistantMeta>(
  (meta) => z.looseObject({ stopReason: z.string() }).safeParse(meta).success,
);
const StoredUsage = z.custom<Usage>((usage) => z.looseObject({ input: z.number() }).safeParse(usage).success);

/** The tool call a result answers. A call ID alone can come again in a later message. */
export type CallRef = { entryId: number; callId: string };

/** One name for a call, unique in the server. */
export const callKey = ({ entryId, callId }: CallRef) => `${entryId}:${callId}`;

/** What an entry holds, by its kind. */
export type EntryBody =
  | { kind: 'user'; user: z.infer<typeof UserContent> }
  | { kind: 'assistant'; message: AssistantMessage }
  // `folded` is what the model reads in place of the result's content.
  | { kind: 'tool_result'; call: CallRef; result: ToolResult; folded?: string }
  | { kind: 'compaction'; compaction: z.infer<typeof CompactionContent>; usage: Usage }
  | { kind: 'notice'; notice: Notice };

export type Entry = { id: number; createdAt: string } & EntryBody;
type EntryOf<Kind extends EntryBody['kind']> = Extract<Entry, { kind: Kind }>;
export type ResultEntry = EntryOf<'tool_result'>;

/** An entry's row in the database, without its IDs and time. */
export type EntryColumns = {
  kind: EntryBody['kind'];
  assistant_entry_id: number | null;
  tool_call_id: string | null;
  content_json: string;
  model_meta_json: string | null;
  usage_json: string | null;
};

const row = (kind: EntryBody['kind'], content: unknown, more: Partial<EntryColumns> = {}): EntryColumns => ({
  kind,
  assistant_entry_id: null,
  tool_call_id: null,
  content_json: JSON.stringify(content),
  model_meta_json: null,
  usage_json: null,
  ...more,
});

export function encodeEntry(body: EntryBody): EntryColumns {
  switch (body.kind) {
    case 'user':
      return row(body.kind, UserContent.parse(body.user));
    case 'assistant': {
      const { role: _role, content, usage, ...meta } = body.message;

      return row(body.kind, content, { model_meta_json: JSON.stringify(meta), usage_json: JSON.stringify(usage) });
    }
    case 'tool_result':
      return row(body.kind, ToolResult.parse(body.result), {
        assistant_entry_id: body.call.entryId,
        tool_call_id: body.call.callId,
      });
    case 'compaction':
      return row(body.kind, CompactionContent.parse(body.compaction), { usage_json: JSON.stringify(body.usage) });
    case 'notice':
      return row(body.kind, NoticeContent.parse(body.notice));
  }
}

export type StoredEntry = EntryColumns & { id: number; created_at: string; folded_text: string | null };

export function decodeEntry(stored: StoredEntry): Entry {
  const { kind } = stored;
  const entry = { id: stored.id, createdAt: stored.created_at };
  const content: unknown = JSON.parse(stored.content_json);
  const usage = () => StoredUsage.parse(JSON.parse(stored.usage_json ?? 'null'));

  switch (kind) {
    case 'user':
      return { ...entry, kind, user: UserContent.parse(content) };
    case 'assistant': {
      const meta = AssistantMeta.parse(JSON.parse(stored.model_meta_json ?? 'null'));
      const message = { ...meta, role: 'assistant', content: AssistantContent.parse(content), usage: usage() } as const;

      return { ...entry, kind, message };
    }
    case 'tool_result': {
      if (stored.assistant_entry_id === null || stored.tool_call_id === null) throw new Error('A result names no call');
      const call = { entryId: stored.assistant_entry_id, callId: stored.tool_call_id };

      const folded = stored.folded_text ?? undefined;

      return { ...entry, kind, call, result: ToolResult.parse(content), ...(folded !== undefined && { folded }) };
    }
    case 'compaction':
      return { ...entry, kind, compaction: CompactionContent.parse(content), usage: usage() };
    case 'notice':
      return { ...entry, kind, notice: NoticeContent.parse(content) };
  }
}

export const isAssistant = (entry: Entry): entry is EntryOf<'assistant'> => entry.kind === 'assistant';
export const isResult = (entry: Entry): entry is ResultEntry => entry.kind === 'tool_result';

/** Whether an entry is a notice that the model is given again after a summary, which then has nothing to say of it. */
export const isRepeatable = (entry: Entry): boolean =>
  entry.kind === 'notice' &&
  ['environment', 'repository', 'instructions', 'skills', 'mcp', 'running'].includes(entry.notice.source);

/** The tools a message calls, also those that it calls through `tool_call`. */
export const toolCalls = ({ content }: Pick<AssistantMessage, 'content'>): ToolCall[] =>
  content.filter((block) => block.type === 'toolCall').map(innerCall);

/** A message's text, without its thinking and its calls. */
export const messageText = (content: AssistantMessage['content']): string =>
  content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(' ');

/** Whether an answer has nothing to read and calls nothing: it is empty, or only thought. */
export const isSilent = ({ content }: Pick<AssistantMessage, 'content'>): boolean =>
  content.every((block) => block.type === 'thinking' || (block.type === 'text' && block.text.trim() === ''));

/**
 * What a reader finds an entry by: the words of the person and the agents, on one line, or the names of files that came
 * without any. A command's output is not.
 */
export function spokenText(body: EntryBody): string | undefined {
  if (body.kind !== 'user' && body.kind !== 'assistant') return undefined;
  if (body.kind === 'user' && body.user.from.kind === 'command') return undefined;
  const text = body.kind === 'user' ? saidOrNamed(body.user) : messageText(body.message.content);

  return text.replace(/\s+/g, ' ').trim() || undefined;
}

const userMessage = (content: string | (TextContent | ImageContent)[], createdAt: string): Message => ({
  role: 'user',
  content,
  timestamp: Date.parse(createdAt),
});

const imageContent = ({ id, mediaType }: Attachment): ImageContent => ({
  type: 'image',
  data: imageRef(id),
  mimeType: mediaType,
});

const instructionsText = (instructions: Instructions = []): string[] =>
  instructions.flatMap(({ path, text }) =>
    text === undefined ? [] : [`<project_instructions path="${path}">\n${text}\n</project_instructions>`],
  );

/**
 * A tool's name as every provider takes it. A model may call one by a name with other characters, which only fails that
 * call, but the call stays in the chat, and another provider would refuse every request that holds it.
 */
const sendable = (name: string) => name.replaceAll(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || '_';

const withSendableCalls = (message: AssistantMessage): AssistantMessage => ({
  ...message,
  content: message.content.map((block) =>
    block.type === 'toolCall' ? { ...block, name: sendable(block.name) } : block,
  ),
});

/**
 * A tool's result as the model reads it: its content, then what the harness has to say about it. `calledAs` is the name
 * that the model called the tool by, which is not the tool's own when it came through `tool_call`.
 */
export function resultMessage(
  entry: Pick<ResultEntry, 'call' | 'result' | 'createdAt' | 'folded'>,
  calledAs = entry.result.toolName,
): ToolResultMessage {
  const { content, isError, diagnostics, instructions } = entry.result;
  const lines = diagnostics.map(({ severity, message }) => `[${severity}] ${message}`).join('\n');
  const added = [...(lines ? [`<harness>\n${lines}\n</harness>`] : []), ...instructionsText(instructions)];

  return {
    role: 'toolResult',
    toolCallId: entry.call.callId,
    toolName: sendable(calledAs),
    content: [
      ...(entry.folded === undefined ? content : [{ type: 'text' as const, text: entry.folded }]),
      ...added.map((text) => ({ type: 'text' as const, text })),
    ],
    isError,
    timestamp: Date.parse(entry.createdAt),
  };
}

const SUMMARY_INTRO = 'The conversation history before this point was compacted into the following summary:';

const TOLD_INTRO =
  'The conversation history before this point was compacted. These are the messages you were sent in it, in order and in their own words. They are history, not new requests: where two of them disagree, the later one holds, and the summary after them says what is done and what is still open.';

const TOLD_OUTRO = 'The summary of all that happened:';

const SUMMARY_OUTRO = `The messages it replaces are kept. When you need an exact detail from them, such as an error or a command, search for its words: ${through('thread_read', { search: '…' })}.`;

/** What the person or another agent sent, as the agent reads it, without its pictures. */
export const messageAsRead = (user: z.infer<typeof UserContent>): string =>
  [asRead(user), attachedLines(user.attachments)].filter(Boolean).join('\n\n');

/** An entry as the model reads it, or undefined for an answer that a stop cut off, or that a provider would refuse as empty. */
export function modelMessage(entry: Entry): Message | undefined {
  switch (entry.kind) {
    case 'user': {
      const text = messageAsRead(entry.user);
      const images = entry.user.attachments.filter(({ kind }) => kind === 'image').map(imageContent);

      return userMessage(images.length > 0 ? [{ type: 'text', text }, ...images] : text, entry.createdAt);
    }
    case 'assistant':
      return entry.message.stopReason === 'aborted' || entry.message.stopReason === 'error' || isSilent(entry.message)
        ? undefined
        : withSendableCalls(entry.message);
    case 'tool_result':
      return resultMessage(entry);
    case 'compaction': {
      const { told, summary } = entry.compaction;
      const intro = told === undefined ? SUMMARY_INTRO : `${TOLD_INTRO}\n\n${told}\n\n${TOLD_OUTRO}`;

      return userMessage(`${intro}\n\n<summary>\n${summary}\n</summary>\n\n${SUMMARY_OUTRO}`, entry.createdAt);
    }
    case 'notice':
      return userMessage(
        [...(entry.notice.text ? [entry.notice.text] : []), ...instructionsText(entry.notice.instructions)].join(
          '\n\n',
        ),
        entry.createdAt,
      );
  }
}
