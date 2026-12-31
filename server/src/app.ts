import { Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { routePath } from 'hono/route';

import { chatGptRoutes } from './account/chatgpt.ts';
import { credentialRoutes } from './account/credentials.ts';
import { accountRoutes } from './account/github-account.ts';
import { modelRoutes } from './account/model-lists.ts';
import { authRoutes, requireSignIn } from './account/sign-in.ts';
import { environmentRoutes } from './environments/environments.ts';
import { attachmentRoutes } from './images/upload-routes.ts';
import { apiError, handleError, logEvent } from './lib/errors.ts';
import { mcpCallbackRoute, mcpRoutes } from './mcp/routes.ts';
import type { Services } from './services.ts';
import { sessionRoutes } from './sessions/routes.ts';

const jsonLimit = bodyLimit({ maxSize: 128 * 1024, onError: () => apiError('request_too_large') });

const SLOW_MS = 1000;

/** Logs a request that failed or was slow, by its route's pattern: its path may name a file, and its query a search. */
const logRequest: MiddlewareHandler = async (c, next) => {
  const since = Date.now();
  await next();
  const ms = Date.now() - since;
  const { status } = c.res;

  if (status < 400 && ms <= SLOW_MS) return;
  const event = status < 400 ? 'Request slow' : 'Request failed';
  const fields = { chat: c.req.param('sessionId'), method: c.req.method, route: routePath(c, -1), status, ms };
  logEvent(event, fields, status >= 500 ? 'error' : 'info');
};

export function createApp(services: Services): Hono {
  const app = new Hono();

  app.onError(handleError);
  app.use('*', logRequest);
  app.notFound(() => apiError('not_found'));
  app.use('/v1/auth/*', jsonLimit);
  authRoutes(app, services);
  mcpCallbackRoute(app, services);
  app.use('*', requireSignIn(services));

  // An image upload has its own body limit, larger than the global one, so it comes first.
  attachmentRoutes(app, services);
  app.use('*', jsonLimit);
  accountRoutes(app, services);
  chatGptRoutes(app, services.chatGpt, services.credentials);
  credentialRoutes(app, services.credentials, services.chatGpt);
  modelRoutes(app, services);
  environmentRoutes(app, services);
  mcpRoutes(app, services);
  sessionRoutes(app, services);

  return app;
}
