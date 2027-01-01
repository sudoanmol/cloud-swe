import { fileURLToPath } from 'node:url';

import type { Server } from 'bun';

import { chatGptRoutes } from './account/chatgpt.ts';
import { credentialRoutes } from './account/credentials.ts';
import { accountRoutes } from './account/github-account.ts';
import { modelRoutes } from './account/model-lists.ts';
import { authRoutes, requireSignIn } from './account/sign-in.ts';
import { attachmentRoutes } from './attachments/upload-routes.ts';
import { environmentRoutes } from './environments/environments.ts';
import { answering, notFound, type Routes, served } from './lib/http.ts';
import { mcpCallbackRoute, mcpRoutes } from './mcp/routes.ts';
import type { Services } from './services.ts';
import type { Connection } from './sessions/live-socket.ts';
import { sessionRoutes } from './sessions/routes.ts';
import { pageRoutes } from './tools/show-html.ts';
import { webApp } from './web-app.ts';

/** The built web app, beside the server in every checkout and release. */
const WEB = fileURLToPath(new URL('../../web/dist', import.meta.url));

/** Everything that answers a request with a response. */
export function api(services: Services) {
  const signedIn = requireSignIn(services);

  const routes: Routes = {
    ...served({ ...authRoutes(services), ...mcpCallbackRoute(services) }),
    ...served(
      {
        ...accountRoutes(services),
        ...chatGptRoutes(services),
        ...credentialRoutes(services),
        ...modelRoutes(services),
        ...environmentRoutes(services),
        ...mcpRoutes(services),
        ...attachmentRoutes(services),
        ...sessionRoutes(services),
        ...pageRoutes(services),
      },
      signedIn,
    ),
  };

  const web = webApp(WEB);

  // Whatever has no route, and a known path with another method: the web app's files, and nothing else for a stranger.
  return { routes, fetch: answering('/*', (request: Request) => web(request) ?? signedIn(request) ?? notFound()) };
}

/** What `Bun.serve` needs beside an address. */
export function createApp(services: Services) {
  const { live } = services;
  const { routes, fetch } = api(services);

  return {
    fetch,
    routes: {
      ...routes,
      '/v1/live': { GET: (request: Request, server: Server<Connection>) => live.upgrade(request, server) },
    },
    websocket: live.handler,
    // No idle limit: a request may wait minutes for a sandbox to start.
    idleTimeout: 0,
  };
}
