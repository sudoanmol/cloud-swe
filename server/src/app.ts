import { chatGptRoutes } from './account/chatgpt.ts';
import { credentialRoutes } from './account/credentials.ts';
import { accountRoutes } from './account/github-account.ts';
import { modelRoutes } from './account/model-lists.ts';
import { authRoutes, requireSignIn } from './account/sign-in.ts';
import { environmentRoutes } from './environments/environments.ts';
import { attachmentRoutes } from './images/upload-routes.ts';
import { answering, notFound, served } from './lib/http.ts';
import { mcpCallbackRoute, mcpRoutes } from './mcp/routes.ts';
import type { Services } from './services.ts';
import { sessionRoutes } from './sessions/routes.ts';

/** What `Bun.serve` needs beside an address. */
export function createApp(services: Services) {
  const signedIn = requireSignIn(services);

  return {
    routes: {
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
        },
        signedIn,
      ),
    },
    // Whatever has no route, and a known path with another method. It tells a stranger nothing.
    fetch: answering('/*', (request: Request) => signedIn(request) ?? notFound()),
    // No idle limit: a request may wait minutes for a sandbox to start.
    idleTimeout: 0,
  };
}
