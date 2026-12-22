/**
 * Path: server/src/app.ts
 * Used by: server/src/index.ts.
 * Purpose: The HTTP API: body limits and sign-in, then the account, credential, model, environment and session routes.
 */

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { accountRoutes } from './account.ts';
import { authRoutes, requireSignIn } from './auth.ts';
import { credentialRoutes } from './credentials.ts';
import { environmentRoutes } from './environments.ts';
import { apiError, handleError } from './errors.ts';
import { modelRoutes } from './models.ts';
import type { Services } from './services.ts';
import { attachmentRoutes } from './sessions/attachment-routes.ts';
import { sessionRoutes } from './sessions/routes.ts';

const jsonLimit = bodyLimit({ maxSize: 128 * 1024, onError: () => apiError('request_too_large') });

export function createApp(services: Services): Hono {
  const app = new Hono();

  app.onError(handleError);

  app.notFound(() => apiError('not_found'));

  app.use('/v1/auth/*', jsonLimit);

  authRoutes(app, services);

  app.use('*', requireSignIn(services));

  // An image upload has its own body limit, larger than the global one, so it comes first.
  attachmentRoutes(app, services);

  app.use('*', jsonLimit);

  accountRoutes(app, services);

  credentialRoutes(app, services.credentials);

  modelRoutes(app, services);

  environmentRoutes(app, services);

  sessionRoutes(app, services);

  return app;
}
