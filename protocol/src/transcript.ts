import { z } from 'zod';

import { ImageMediaType } from './attachments.ts';
import { AttachmentId, Cursor, EntryId, OperationId, Timestamp, ToolCallId, ToolName } from './primitives.ts';
import { MessageFrom } from './senders.ts';

export const ContentBlock = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string() }),
  z.strictObject({ kind: z.literal('reasoning'), text: z.string() }),
  z.strictObject({
    kind: z.literal('tool_call'),
    toolCallId: ToolCallId,
    name: ToolName,
    arguments: z.record(z.string(), z.json()),
  }),
  // The bytes are fetched from GET /v1/sessions/:sessionId/attachments/:attachmentId.
  z.strictObject({ kind: z.literal('image'), attachmentId: AttachmentId, mediaType: ImageMediaType }),
]);

export type ContentBlock = z.infer<typeof ContentBlock>;

export const ToolOutcome = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unavailable'), reason: z.string().min(1) }),
  z.strictObject({ kind: z.literal('pending') }),
  z.strictObject({ kind: z.literal('running'), output: z.string().optional() }),
  z.strictObject({ kind: z.literal('succeeded'), output: z.string().nullable() }),
  z.strictObject({ kind: z.literal('failed'), message: z.string().min(1), output: z.string().optional() }),
  z.strictObject({ kind: z.literal('interrupted'), reason: z.string().min(1), output: z.string().optional() }),
  z.strictObject({
    kind: z.literal('uncertain'),
    operationId: OperationId,
    reason: z.string().min(1),
    output: z.string().optional(),
  }),
]);

const NestedCallSummary = z.strictObject({
  localId: z.number().int().positive(),
  name: z.string().min(1),
  argumentsPreview: z.string(),
  status: z.enum(['running', 'succeeded', 'failed', 'interrupted']),
  durationMs: z.number().nonnegative().optional(),
  error: z.string().optional(),
});

// An image a tool returned, in the order the tool's result holds them (content, then details, then structured output),
// stored as an attachment: its bytes are fetched from GET /v1/sessions/:sessionId/attachments/:attachmentId. In
// `details` and `structuredOutput` the image stays as `{ type: 'image', mimeType }`, without its data.
const ToolImage = z.strictObject({ attachmentId: AttachmentId, mediaType: ImageMediaType });

export const ToolActivity = z.strictObject({
  toolCallId: ToolCallId,
  parentToolCallId: ToolCallId.nullable().default(null),
  name: ToolName,
  arguments: z.record(z.string(), z.json()).nullable(),
  outcome: ToolOutcome,
  structuredOutput: z.json().optional(),
  details: z.json().optional(),
  nestedCalls: z.array(NestedCallSummary).default([]),
  images: z.array(ToolImage).max(100).default([]),
});

export type ToolActivity = z.infer<typeof ToolActivity>;

// How a user's message reached the agent. `operationId` is the one it was admitted with, the same as in
// `Session.pending`: for the person's, their request's. `steered` is true when it joined a run that was already going,
// before that run's next model request; false when it started a run of its own: sent to an idle chat (whatever its mode),
// queued behind a run (`followUp`), or a steer the run ended before reading.
export const SentMessage = z.strictObject({ operationId: OperationId, steered: z.boolean() });

export type SentMessage = z.infer<typeof SentMessage>;

// Why a conversation was summarised: asked for by hand, near the model's limit, or refused by the model as too long.
export const CompactionReason = z.enum(['manual', 'threshold', 'overflow']);

export type CompactionReason = z.infer<typeof CompactionReason>;

const entryFields = { id: EntryId, createdAt: Timestamp };

// A committed transcript entry. Its ID is stable, but its projection is not: a tool entry's outcome can change (an
// uncertain remote command resolves), so a client replaces an entry it holds when the same ID arrives again.
export const Entry = z.discriminatedUnion('kind', [
  // From here on the model sees a summary of what came before. Nothing before it is removed.
  z.strictObject({ ...entryFields, kind: z.literal('compaction') }),
  // Context the server wrote for the model, such as what a rewind kept. It has nothing to show.
  z.strictObject({ ...entryFields, kind: z.literal('notice') }),
  z.strictObject({
    ...entryFields,
    kind: z.literal('message'),
    role: z.enum(['user', 'assistant']),
    content: z.array(ContentBlock).min(1),
    status: z.enum(['committed', 'interrupted']),
    // Both are on every message of the role `user`, and on no other.
    from: MessageFrom.optional(),
    sent: SentMessage.optional(),
  }),
  z.strictObject({
    ...entryFields,
    kind: z.literal('tool'),
    ...ToolActivity.shape,
  }),
]);

export type Entry = z.infer<typeof Entry>;

export const HISTORY_PAGE_LIMIT = 100;

// Live tool activity a snapshot carries; any beyond it are reported as truncated.
export const SNAPSHOT_TOOLS_LIMIT = 100;

// Entries oldest first. `nextCursor` pages backwards, to older entries, and is null when there are none.
export const HistoryResponse = z.strictObject({
  entries: z.array(Entry).max(HISTORY_PAGE_LIMIT),
  nextCursor: Cursor.nullable(),
});

/**
 * What is happening now and not yet committed: the assistant message being streamed (null between messages) and the
 * running tools. It is provisional: each `live` value replaces the previous one whole, and once the message commits
 * it arrives as an entry and leaves `message`. That entry's `createdAt` is the message's own, when it started, so a
 * client can tell that the two are one message.
 */
export const LiveState = z.strictObject({
  message: z.strictObject({ createdAt: Timestamp, content: z.array(ContentBlock).min(1) }).nullable(),
  tools: z.array(ToolActivity).max(SNAPSHOT_TOOLS_LIMIT),
  toolsTruncated: z.boolean(),
});

export type LiveState = z.infer<typeof LiveState>;
