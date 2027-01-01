import {
  type Attachment,
  ATTACHMENT_LIMITS,
  AttachmentParams,
  UploadParams,
  UploadQuery,
} from '@cloud-swe/protocol/attachments';

import { parse, refusal, respond } from '../lib/errors.ts';
import { type Handler, queryOf, type Routes } from '../lib/http.ts';
import type { Services } from '../services.ts';
import { Attachments } from './attachments.ts';
import { type AttachmentFile, attachmentOf } from './uploads.ts';

const UPLOAD = '/v1/attachments/:attachmentId';
const SENT = '/v1/sessions/:sessionId/attachments/:attachmentId';

/** For the marks that `encodeURIComponent` leaves and a header may not have. */
const encoded = (mark: string) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`;

/** The body, piece by piece. One that breaks off is the client's going away. */
async function* bodyOf(request: Request): AsyncGenerator<Uint8Array> {
  const body: AsyncIterable<Uint8Array> | null = request.body;

  try {
    yield* body ?? [];
  } catch {
    throw refusal('invalid_request');
  }
}

/**
 * A stored file. Only the types that the app shows as images are named. Any other is for the browser to save and never to
 * open: a page or an SVG of the owner's would run as a part of the app.
 */
function serve(
  path: string,
  { mediaType, name, isImage }: { mediaType: string; name: string | null; isImage: boolean },
): Response {
  const asName = name === null ? '' : `; filename*=UTF-8''${encodeURIComponent(name).replaceAll(/['()*]/g, encoded)}`;

  return new Response(Bun.file(path), {
    headers: {
      'Content-Type': isImage ? mediaType : 'application/octet-stream',
      'Content-Disposition': `${isImage ? 'inline' : 'attachment'}${asName}`,
      // The bytes never change under an ID.
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function attachmentRoutes({ env, db, uploads }: Services): Routes {
  const upload: Handler = async (request) => {
    const { attachmentId } = parse(UploadParams, request.params);
    const { name } = parse(UploadQuery, queryOf(request));
    // Before any of it is read.
    if (Number(request.headers.get('Content-Length')) > ATTACHMENT_LIMITS.fileBytes)
      throw refusal('attachment_too_large');

    const mediaType = request.headers.get('Content-Type') ?? undefined;
    const stored = await uploads.add(attachmentId, { name, mediaType, body: bodyOf(request) });

    if (!stored.ok) return respond(stored);

    return Response.json(stored.value.attachment, { status: stored.value.created ? 201 : 200 });
  };

  const waiting = (params: unknown) => {
    const { attachmentId } = parse(UploadParams, params);
    const found = uploads.get(attachmentId);
    if (!found) throw refusal('attachment_not_found');

    return { id: attachmentId, found };
  };

  const sent =
    (file: AttachmentFile): Handler =>
    ({ params }) => {
      const { sessionId, attachmentId } = parse(AttachmentParams, params);
      if (!db.sql.query('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) throw refusal('session_not_found');
      const found = new Attachments(db, env.DATA_DIR, sessionId).file(attachmentId, file);

      return found.ok ? serve(found.value.path, found.value) : respond(found);
    };

  return {
    [UPLOAD]: {
      PUT: upload,
      GET: ({ params }) => {
        const { id, found } = waiting(params);

        return Response.json(attachmentOf(id, found) satisfies Attachment);
      },
      DELETE: ({ params }) => {
        uploads.remove(parse(UploadParams, params).attachmentId);

        return new Response(null, { status: 204 });
      },
    },
    [`${UPLOAD}/image`]: {
      GET: ({ params }) => {
        const { id, found } = waiting(params);
        if (!found.model) throw refusal('attachment_not_found');

        return serve(uploads.path(id, 'model'), { ...found.model, name: found.name, isImage: true });
      },
    },
    [SENT]: { GET: sent('model') },
    [`${SENT}/original`]: { GET: sent('original') },
  };
}
