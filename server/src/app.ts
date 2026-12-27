import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { credentialRoutes } from './account/credentials.ts';
import { accountRoutes } from './account/github-account.ts';
import { modelRoutes } from './account/models.ts';
import { authRoutes, requireSignIn } from './account/sign-in.ts';
import { environmentRoutes } from './environments/environments.ts';
import { attachmentRoutes } from './images/upload-routes.ts';
import { apiError, handleError } from './lib/errors.ts';
import { mcpCallbackRoute, mcpRoutes } from './mcp/routes.ts';
import type { Services } from './services.ts';
import { sessionRoutes } from './sessions/routes.ts';

const jsonLimit = bodyLimit({ maxSize: 128 * 1024, onError: () => apiError('request_too_large') });

export function createApp(services: Services): Hono {
  const app = new Hono();

  app.onError(handleError);
  app.notFound(() => apiError('not_found'));
  app.use('/v1/auth/*', jsonLimit);
  authRoutes(app, services);
  mcpCallbackRoute(app, services);
  app.use('*', requireSignIn(services));

  // An image upload has its own body limit, larger than the global one, so it comes first.
  attachmentRoutes(app, services);
  app.use('*', jsonLimit);
  accountRoutes(app, services);
  credentialRoutes(app, services.credentials);
  modelRoutes(app, services);
  environmentRoutes(app, services);
  mcpRoutes(app, services);
  sessionRoutes(app, services);

  return app;
}
