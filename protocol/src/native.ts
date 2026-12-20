/**
 * Path: protocol/src/native.ts
 * Used by: the @cloud-swe/protocol/native package export.
 * Purpose: Tolerant schemas for the parts of native Pi records the server projects.
 */

import { z } from 'zod';

import { ATTACHMENT_LIMITS, ImageMediaType } from './attachments.ts';
import { AttachmentId, type ContentBlock, FollowUpOrigin, OperationId, ToolCallId, ToolName } from './index.ts';

// Pi writes this text in place of thinking the provider redacted, and Bedrock appends it to what it already has. It
// says nothing to a reader: a thought made only of it is a thought with no text.
const REDACTED_REASONING = '[Reasoning redacted]';

function withoutRedactedMarker(thinking: string): string {
  return thinking.includes(REDACTED_REASONING) ? thinking.replaceAll(REDACTED_REASONING, '').trim() : thinking;
}

// The Pi content blocks the server projects. Transforms must not throw: limits live in the schemas, so a block over one
// is dropped like any it doesn't recognise.
const NativeBlock = z.union([
  z.object({ type: z.literal('text'), text: z.string() }).transform(({ text }) => ({ kind: 'text' as const, text })),
  z
    .object({ type: z.literal('thinking'), thinking: z.string() })
    .transform(({ thinking }) => ({ kind: 'reasoning' as const, text: withoutRedactedMarker(thinking) })),
  z
    .object({ type: z.literal('toolCall'), id: ToolCallId, name: ToolName, arguments: z.record(z.string(), z.json()) })
    .transform(({ id, name, arguments: args }) => ({
      kind: 'tool_call' as const,
      toolCallId: id,
      name,
      arguments: args,
    })),
]);

// Total over any value, so no Pi content can fail a view: a string is one text block, an array keeps the blocks it
// recognises (the rest stay in the raw native payload), and anything else is no content.
export const NativeContent = z
  .union([
    z.string().transform((text): ContentBlock[] => [{ kind: 'text', text }]),
    z
      .array(NativeBlock.nullable().catch(null))
      .transform((blocks): ContentBlock[] => blocks.flatMap((block) => (block ? [block] : []))),
  ])
  .catch([]);

// Pi's image content: a tool's image as base64, or a user's attachment as `attachment:<id>`. NativeContent drops it,
// because a projected user image names an attachment, which only the entry's data below knows. A tool's image is listed
// in `ToolActivity.images` and fetched by its attachmentId; its base64 never reaches a client.
export const NativeImage = z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() });

// The parts of a tool result that can hold images, as free JSON, for listing them and replacing their base64.
export const NativeToolOutput = z.object({
  content: z.json().optional(),
  details: z.json().optional(),
  structuredOutput: z.json().optional(),
});

export type NativeToolOutput = z.infer<typeof NativeToolOutput>;

// The data of a user message the server places as its own entry kind: the operation ID of the person's request that
// sent it, its images' attachments in the order of the message's image content, and the structured origin when written
// by the server for a decided question or secret request.
export const NativeUserMessage = z.object({
  operationId: OperationId.optional(),
  attachments: z
    .array(z.object({ id: AttachmentId, mediaType: ImageMediaType }))
    .max(ATTACHMENT_LIMITS.perMessage)
    .default([]),
  followUp: FollowUpOrigin.optional(),
});

// A settlement's detail is free JSON; only our own fixed text is ever read from it.
export const NativeDetail = z.string().optional().catch(undefined);

const NativeDiagnostic = z.object({ severity: z.string(), code: z.string().optional(), message: z.string() });

export const NativeToolData = z.object({ diagnostics: z.array(NativeDiagnostic) });

export const NativeToolResult = z.object({
  role: z.literal('toolResult'),
  toolCallId: ToolCallId,
  toolName: ToolName,
  content: NativeContent,
  isError: z.boolean(),
  timestamp: z.number(),
  details: z.json().optional(),
  structuredOutput: z.json().optional(),
});

export const NativeNestedResult = NativeToolData.extend({
  isError: z.boolean(),
  structuredOutput: z.json().optional(),
  details: z.json().optional(),
});

export type NativeNestedResult = z.infer<typeof NativeNestedResult>;

export const NativeNestedText = z.union([
  z.string(),
  z.object({ output: z.string() }).transform(({ output }) => output),
]);

export const NativeCodemodeDetails = z.object({
  calls: z.array(
    z.object({
      id: z.number().int().positive(),
      name: z.string(),
      args: z.string(),
      status: z.enum(['running', 'ok', 'error', 'cancelled']),
      durationMs: z.number().nonnegative().optional(),
      error: z.string().optional(),
    }),
  ),
});

const slot = {
  callId: ToolCallId,
  name: ToolName,
  status: z.enum(['pending', 'running', 'done']),
  taskId: z.number().int().positive().optional(),
  entry: z.number().int().positive().optional(),
  output: z.string().optional(),
  details: z.json().optional(),
  diagnostics: z.array(NativeDiagnostic).optional(),
};

export const NativeLive = z.object({
  tools: z.array(z.object(slot)).optional(),
  nestedTools: z
    .array(
      z.object({
        ...slot,
        taskId: z.number().int().positive(),
        parentTaskId: z.number().int().positive(),
        parentCallId: ToolCallId,
        arguments: z.record(z.string(), z.json()),
        summary: z.object({ isError: z.boolean(), error: z.string().optional() }).optional(),
      }),
    )
    .optional(),
  generation: z
    .object({
      message: z.object({ role: z.literal('assistant'), content: NativeContent, timestamp: z.number() }).optional(),
    })
    .optional(),
});
