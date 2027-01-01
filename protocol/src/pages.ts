import { z } from 'zod';

import { AttachmentId, SessionId } from './primitives.ts';

/** In the `details` of a `show_html` call that succeeded. Its title is in the call's arguments. */
export const ShownPage = z.strictObject({ pageId: AttachmentId });

export type ShownPage = z.infer<typeof ShownPage>;

/**
 * GET /v1/sessions/:sessionId/pages/:pageId answers with a page that the agent made, as HTML, for a frame with
 * `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`. Its own policy locks it up the same way wherever
 * it is opened: it has an origin of its own, so it can't reach the app, its cookies or the API.
 */
export const PageParams = z.strictObject({ sessionId: SessionId, pageId: AttachmentId });

/** What a page sends the one around it, from the origin `null`, whenever it has another height. */
export const PageMessage = z.strictObject({ kind: z.literal('height'), height: z.number().nonnegative() });

export type PageMessage = z.infer<typeof PageMessage>;
