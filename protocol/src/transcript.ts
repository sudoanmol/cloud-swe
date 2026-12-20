/**
 * Path: protocol/src/transcript.ts
 * Used by: protocol/src/index.ts.
 * Purpose: What a conversation's transcript projects to: content blocks, tool activity, entries, history pages and the live layer.
 */

import { z } from 'zod';

import { ImageMediaType } from './attachments.ts';
import { SecretHosts, SecretName } from './environments.ts';
import { AttachmentId, Cursor, EntryId, OperationId, Timestamp, ToolCallId, ToolName } from './primitives.ts';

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

export const NestedCallSummary = z.strictObject({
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
export const ToolImage = z.strictObject({ attachmentId: AttachmentId, mediaType: ImageMediaType });

export const ToolActivity = z.strictObject({
  toolCallId: ToolCallId,
  parentToolCallId: ToolCallId.nullable().default(null),
  taskId: z.string().min(1).nullable().default(null),
  name: ToolName,
  arguments: z.record(z.string(), z.json()).nullable(),
  outcome: ToolOutcome,
  structuredOutput: z.json().optional(),
  details: z.json().optional(),
  nestedCalls: z.array(NestedCallSummary).default([]),
  images: z.array(ToolImage).max(100).default([]),
});

export type ToolActivity = z.infer<typeof ToolActivity>;

// How a message the person sent reached the agent, on its user message entry. `operationId` is the request's that sent
// it. `steered` is true when Pi took it into a run that was already going, after a tool round; false when it started a
// run of its own: sent to an idle chat (whatever its mode), queued behind a run (`followUp`), or a steer the run ended
// before reading. Absent on the agent's messages, on messages the server writes (a question's answer, a secret
// request's outcome), and on messages stored before 2026-12-12, whose way in is not known.
export const SentMessage = z.strictObject({ operationId: OperationId, steered: z.boolean() });

export type SentMessage = z.infer<typeof SentMessage>;

// Structured identity of a user-role message written by the server for a decided question or secret request, so clients
// render and split turns from data rather than matching model-facing prose.
export const FollowUpOrigin = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('question_answer'),
    questionId: z.uuid(),
    // Empty when the user declined the question.
    pairs: z.array(z.strictObject({ question: z.string(), answer: z.string() })),
  }),
  z.strictObject({
    kind: z.literal('secret_outcome'),
    requestId: z.uuid(),
    name: SecretName,
    outcome: z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('provided'), hosts: SecretHosts }),
      z.strictObject({ state: z.literal('declined') }),
    ]),
  }),
]);

export type FollowUpOrigin = z.infer<typeof FollowUpOrigin>;

const entryFields = { id: EntryId, createdAt: Timestamp, native: z.json().optional() };

// A committed transcript entry. Its ID is stable, but its projection is not: a tool entry's outcome can change (an
// uncertain remote command resolves), so a client replaces an entry it holds when the same ID arrives again.
export const Entry = z.discriminatedUnion('kind', [
  z.strictObject({ ...entryFields, kind: z.literal('native'), nativeKind: z.string().min(1), payload: z.json() }),
  z.strictObject({
    ...entryFields,
    kind: z.literal('message'),
    role: z.enum(['user', 'assistant']),
    content: z.array(ContentBlock).min(1),
    status: z.enum(['committed', 'interrupted']),
    sent: SentMessage.optional(),
    followUp: FollowUpOrigin.optional(),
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

// Entries oldest first. `nextCursor` pages backwards, to older entries.
export const HistoryResponse = z.strictObject({
  entries: z.array(Entry).max(HISTORY_PAGE_LIMIT),
  nextCursor: Cursor.nullable(),
});

/**
 * What is happening now and not yet committed: the assistant message Pi is streaming (null between messages) and the
 * running tools. It is provisional: each `live` value replaces the previous one whole, and once the message commits
 * it arrives as an entry and leaves `message`.
 */
export const LiveState = z.strictObject({
  message: z.strictObject({ createdAt: Timestamp, content: z.array(ContentBlock).min(1) }).nullable(),
  tools: z.array(ToolActivity).max(SNAPSHOT_TOOLS_LIMIT),
  toolsTruncated: z.boolean(),
});

export type LiveState = z.infer<typeof LiveState>;
