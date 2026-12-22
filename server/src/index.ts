/**
 * Path: server/src/index.ts
 * Used by: server/wrangler.jsonc (Worker entry point).
 * Purpose: Body limits and sign-in, then the account, credential, environment and session routes. Exports the Durable Object classes wrangler binds.
 */

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { accountRoutes } from './account.ts';
import { authRoutes, requireAuthSetup, requireSignIn } from './auth.ts';
import { credentialRoutes } from './credentials.ts';
import type { Env } from './env.ts';
import { environmentRoutes } from './environments.ts';
import { apiError, handleError } from './errors.ts';
import { ATTACHMENT_PATH, attachmentUpload, ORIGINAL_PATH, sessionRoutes } from './sessions/routes.ts';

export { Credentials } from './credentials.ts';

// An export name is its Durable Object's identity on Cloudflare: a new name starts with empty storage (see wrangler.jsonc).
export { Catalog as CatalogV2 } from './sessions/catalog.ts';

export { SessionThread as SessionThreadV2 } from './sessions/thread.ts';

const app = new Hono<{ Bindings: Env }>();

app.onError(handleError);

// An image upload has its own body limit, larger than the global one, so it comes first; still behind sign-in.
app.put(ATTACHMENT_PATH, requireAuthSetup, requireSignIn, ...attachmentUpload('model'));

app.put(ORIGINAL_PATH, requireAuthSetup, requireSignIn, ...attachmentUpload('original'));

app.use('*', bodyLimit({ maxSize: 128 * 1024, onError: () => apiError('request_too_large') }));

app.use('*', requireAuthSetup);

authRoutes(app);

app.use('*', requireSignIn);

accountRoutes(app);

credentialRoutes(app);

environmentRoutes(app);

// Creation and the list go to the Catalog; everything under a session goes straight to its Thread.
sessionRoutes(app);

app.notFound(() => apiError('not_found'));

export default app;
