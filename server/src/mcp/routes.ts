import { ListMcpServersResponse, McpServerConfig, McpServerParams } from '@cloud-swe/protocol/mcp';
import type { Hono } from 'hono';
import { z } from 'zod';

import { apiError, parse, parseBody, respond } from '../lib/errors.ts';
import type { Services } from '../services.ts';

const SERVERS = '/v1/mcp/servers';

const CallbackQuery = z.object({ code: z.string().min(1), state: z.string().min(1), iss: z.string().optional() });

/**
 * Where a provider's page returns to after a sign-in to an MCP server. The browser that opens it has no token, so the
 * proof is the one-time state that only the client who started the sign-in was given.
 */
export function mcpCallbackRoute(app: Hono, { mcp }: Services) {
  app.get(`${SERVERS}/:name/callback`, async (c) => {
    c.header('Cache-Control', 'no-store');
    const { name } = parse(McpServerParams, c.req.param());
    // A provider also returns here with an error instead of a code, when the person declines.
    const answer = CallbackQuery.safeParse(c.req.query());

    if (!answer.success || !(await mcp.finishSignIn(name, answer.data))) return apiError('invalid_sign_in_code');

    return c.text(`Signed in to ${name}. You can close this page.`);
  });
}

export function mcpRoutes(app: Hono, { mcp }: Services) {
  app.use(`${SERVERS}/*`, async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get(SERVERS, (c) => c.json(ListMcpServersResponse.parse({ servers: mcp.servers.views() })));

  app.put(`${SERVERS}/:name`, async (c) => {
    const { name } = parse(McpServerParams, c.req.param());

    return respond(mcp.put(name, await parseBody(c, McpServerConfig)));
  });

  app.delete(`${SERVERS}/:name`, (c) => respond(mcp.delete(parse(McpServerParams, c.req.param()).name), 204));

  app.post(`${SERVERS}/:name/test`, async (c) => respond(await mcp.test(parse(McpServerParams, c.req.param()).name)));
}
