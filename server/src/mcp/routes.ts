import { ListMcpServersResponse, McpServerConfig, McpServerParams } from '@cloud-swe/protocol/mcp';
import { z } from 'zod';

import { apiError, parse, respond } from '../lib/errors.ts';
import { parseBody, queryOf, type Routes } from '../lib/http.ts';
import type { Services } from '../services.ts';

const SERVERS = '/v1/mcp/servers';
const CallbackQuery = z.object({ code: z.string().min(1), state: z.string().min(1), iss: z.string().optional() });
const nameIn = (params: unknown) => parse(McpServerParams, params).name;

/**
 * Where a provider's page returns to after a sign-in to an MCP server. The browser that opens it has no token, so the
 * proof is the one-time state that only the client who started the sign-in was given.
 */
export const mcpCallbackRoute = ({ mcp }: Services): Routes => ({
  [`${SERVERS}/:name/callback`]: {
    async GET(request) {
      const name = nameIn(request.params);
      // A provider also returns here with an error instead of a code, when the person declines.
      const answer = CallbackQuery.safeParse(queryOf(request));

      if (!answer.success || !(await mcp.finishSignIn(name, answer.data))) return apiError('invalid_sign_in_code');

      return new Response(`Signed in to ${name}. You can close this page.`);
    },
  },
});

export const mcpRoutes = ({ mcp }: Services): Routes => ({
  [SERVERS]: { GET: () => Response.json(ListMcpServersResponse.parse({ servers: mcp.servers.views() })) },
  [`${SERVERS}/:name`]: {
    PUT: async (request) => respond(mcp.put(nameIn(request.params), await parseBody(request, McpServerConfig))),
    DELETE: ({ params }) => respond(mcp.delete(nameIn(params)), 204),
  },
  [`${SERVERS}/:name/test`]: { POST: async ({ params }) => respond(await mcp.test(nameIn(params))) },
});
