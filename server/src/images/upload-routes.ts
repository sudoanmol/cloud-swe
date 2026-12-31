import { ATTACHMENT_LIMITS, Attachment, AttachmentParams, ImageMediaType } from '@cloud-swe/protocol/attachments';

import { apiError, parse, refusal, respond } from '../lib/errors.ts';
import { type Handler, readBody, type Routes } from '../lib/http.ts';
import type { Services } from '../services.ts';
import { type AttachmentFile, Attachments } from './attachments.ts';
import { imageSize } from './image-size.ts';

const PATH = '/v1/sessions/:sessionId/attachments/:attachmentId';

const FILES = [
  { path: PATH, file: 'model', maxSize: ATTACHMENT_LIMITS.modelBytes },
  { path: `${PATH}/original`, file: 'original', maxSize: ATTACHMENT_LIMITS.originalBytes },
] as const satisfies { path: string; file: AttachmentFile; maxSize: number }[];

export function attachmentRoutes({ env, db }: Services): Routes {
  /** An unknown session is 404 before any refusal of the upload, and nothing is written for one. */
  const named = (params: unknown) => {
    const { sessionId, attachmentId } = parse(AttachmentParams, params);

    if (!db.sql.query('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) throw refusal('session_not_found');

    return { attachmentId, attachments: new Attachments(db, env.DATA_DIR, sessionId) };
  };

  const upload =
    (file: AttachmentFile, maxSize: number): Handler =>
    async (request) => {
      const { attachmentId, attachments } = named(request.params);
      const bytes = await readBody(request, maxSize, 'attachment_too_large');
      const contentType = request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
      const mediaType = parse(ImageMediaType, contentType, 'attachment_type_unsupported');

      if (bytes.length === 0) return apiError('invalid_request');

      if (file === 'model') {
        const size = await imageSize(bytes, mediaType);

        if (!size) return apiError('attachment_type_unsupported');

        if (Math.max(size.width, size.height) > ATTACHMENT_LIMITS.modelEdge)
          return apiError('attachment_dimensions_too_large');
      }

      const stored = await attachments.upload(attachmentId, file, { mediaType, bytes });

      if (!stored.ok) return respond(stored);
      const { created, ...attachment } = stored.value;

      return Response.json(Attachment.parse({ id: attachmentId, ...attachment }), { status: created ? 201 : 200 });
    };

  const download =
    (file: AttachmentFile): Handler =>
    ({ params }) => {
      const { attachmentId, attachments } = named(params);
      const found = attachments.file(attachmentId, file);

      if (!found.ok) return respond(found);

      // The bytes never change under an ID.
      return new Response(Bun.file(found.value.path), {
        headers: {
          'Content-Type': found.value.mediaType,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    };

  return Object.fromEntries(
    FILES.map(({ path, file, maxSize }) => [path, { GET: download(file), PUT: upload(file, maxSize) }]),
  );
}
