import { z } from 'zod';

export const SessionId = z.uuid().brand<'SessionId'>();
export const OperationId = z.uuid().brand<'OperationId'>();
export const RunId = z.uuid().brand<'RunId'>();
export const WorkspaceId = z.uuid().brand<'WorkspaceId'>();
export const EntryId = z.string().min(1).max(256).brand<'EntryId'>();
// OpenAI's joins two IDs of its own, and says of neither how long it can be.
export const ToolCallId = z.string().min(1).max(1024).brand<'ToolCallId'>();
export const Timestamp = z.iso.datetime();
export const Cursor = z.string().min(1).max(512).brand<'Cursor'>();

// One conversation in a session: a rewind starts another. No other in its session ever has its ID. Opaque to clients, who only compare and send it back.
export const ConversationId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .brand<'ConversationId'>();

// An uploaded image, named by the client before upload like an operation ID, so a retried upload is the same one.
export const AttachmentId = z.uuid().brand<'AttachmentId'>();

export const ToolName = z.string().min(1).max(256);
