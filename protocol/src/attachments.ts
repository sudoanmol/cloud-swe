import { z } from 'zod';

import { AttachmentId, SessionId } from './primitives.ts';

export const ATTACHMENT_LIMITS = {
  fileBytes: 50 * 1024 * 1024,
  perMessage: 20,
} as const;

/** The images a model takes, and the only files that are served as what they are. */
export const ImageMediaType = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A file's own name, without a folder. */
const FileName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\p{Cc}]+$/u, 'A file name holds no folder and no control character');

/**
 * A file the person attached. The model is shown an `image` and told where every file is in the sandbox. `mediaType` and
 * `bytes` are of the file as it was uploaded. The type is read from the bytes for an image, and is the client's word for
 * anything else.
 */
export const Attachment = z.strictObject({
  id: AttachmentId,
  kind: z.enum(['image', 'file']),
  name: FileName,
  mediaType: z
    .string()
    .max(127)
    .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/),
  bytes: z.int().positive().max(ATTACHMENT_LIMITS.fileBytes),
});

export type Attachment = z.infer<typeof Attachment>;

/**
 * PUT /v1/attachments/:attachmentId?name=… uploads a file, before any message or chat of it exists. The body is the
 * file's raw bytes, with its own limit instead of the global 128 KiB. It answers with the `Attachment`: 201, or 200 when a
 * retry finds it already stored. Other bytes or another name under the same ID are `operation_conflict`. GET on the same
 * path answers with the `Attachment` while it waits for a message, GET on `…/image` with an image as the model will see
 * it, and DELETE drops it: 204, also when it is gone.
 */
export const UploadParams = z.strictObject({ attachmentId: AttachmentId });
export const UploadQuery = z.strictObject({ name: FileName });

/**
 * GET /v1/sessions/:sessionId/attachments/:attachmentId, once a message of the chat has it, or for an image a tool
 * returned: the image as the model sees it. `…/original` is the file as it was uploaded, which the browser is told to
 * download unless it is an `ImageMediaType`.
 */
export const AttachmentParams = z.strictObject({ sessionId: SessionId, attachmentId: AttachmentId });

// The uploads a message sends, in the order the model sees them, after its text.
export const MessageAttachments = z
  .array(AttachmentId)
  .max(ATTACHMENT_LIMITS.perMessage)
  .refine((ids) => new Set(ids).size === ids.length, 'Attachments must be unique');
