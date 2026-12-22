/**
 * Path: server/src/sessions/attachment-routes.ts
 * Used by: server/src/app.ts.
 * Purpose: The upload and download routes for a session's images, each upload with its own body limit instead of the global one.
 */

import { ATTACHMENT_LIMITS, Attachment, AttachmentParams, ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { type AttachmentFile, Attachments } from '../attachments.ts';
import { apiError, respond } from '../errors.ts';
import { imageSize } from '../image-size.ts';
import type { Services } from '../services.ts';

const PATH = '/v1/sessions/:sessionId/attachments/:attachmentId';

const FILES = [
  { path: PATH, file: 'model', maxSize: ATTACHMENT_LIMITS.modelBytes },
  { path: `${PATH}/original`, file: 'original', maxSize: ATTACHMENT_LIMITS.originalBytes },
] as const satisfies { path: string; file: AttachmentFile; maxSize: number }[];

/** Registered after sign-in and ahead of the global body limit, which is smaller than an image. */
export function attachmentRoutes(app: Hono, { env, db }: Services) {
  const attachments = (sessionId: string) => new Attachments(db, env.DATA_DIR, sessionId);

  for (const { path, file, maxSize } of FILES) {
    // An unknown session is 404 before any refusal of the upload, and nothing is written for one.
    app.on(['GET', 'PUT'], path, async (c, next) => {
      const params = AttachmentParams.safeParse(c.req.param());

      if (!params.success) return apiError('invalid_request');

      if (!db.sql.query('SELECT 1 FROM sessions WHERE id = ?').get(params.data.sessionId)) {
        return apiError('session_not_found');
      }

      await next();

      return undefined;
    });

    // The limit refuses a larger Content-Length before reading the body, and stops reading a chunked one at the limit.
    app.put(path, bodyLimit({ maxSize, onError: () => apiError('attachment_too_large') }), async (c) => {
      const { sessionId, attachmentId } = AttachmentParams.parse(c.req.param());
      const mediaType = ImageMediaType.safeParse(c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase());

      if (!mediaType.success) return apiError('attachment_type_unsupported');
      const bytes = new Uint8Array(await c.req.arrayBuffer());

      if (bytes.length === 0) return apiError('invalid_request');

      if (file === 'model') {
        const size = imageSize(bytes, mediaType.data);

        if (!size) return apiError('attachment_type_unsupported');

        if (Math.max(size.width, size.height) > ATTACHMENT_LIMITS.modelEdge) {
          return apiError('attachment_dimensions_too_large');
        }
      }

      const stored = await attachments(sessionId).upload(attachmentId, file, { mediaType: mediaType.data, bytes });

      if (!stored.ok) return respond(stored);
      const { created, ...attachment } = stored.value;

      return c.json(Attachment.parse({ id: attachmentId, ...attachment }), created ? 201 : 200);
    });

    app.get(path, (c) => {
      const { sessionId, attachmentId } = AttachmentParams.parse(c.req.param());
      const found = attachments(sessionId).file(attachmentId, file);

      if (!found.ok) return respond(found);

      // The bytes never change under an ID.
      return new Response(Bun.file(found.value.path), {
        headers: {
          'Content-Type': found.value.mediaType,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    });
  }
}
