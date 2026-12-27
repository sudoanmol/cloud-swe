import { createHash, randomBytes } from 'node:crypto';

import { createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { toolServer, type ToolLog } from './mcp-tools.ts';

const secret = (kind: string) => `${kind}-${randomBytes(18).toString('base64url')}`;

type Options = {
  /** The key it wants in the header `X-Api-Key`. */
  key?: string;
  /** Whether it wants a sign-in, at a provider that is the same process. */
  oauth?: boolean;
  port?: number;
  /** The name of one more tool. */
  extra?: string;
};

/** A real MCP server on this machine, over HTTP, with an OAuth provider double when it wants a sign-in. */
export function mcpServer({ key, oauth = false, port = 0, extra }: Options = {}) {
  const log: ToolLog = { ran: [], aborted: [] };
  const requests: string[] = [];
  // Every token and code the provider ever gave out, to look for where none may be.
  const issued: string[] = [];
  const codes = new Map<string, { challenge: string; redirect: string }>();
  let access: string | undefined;
  let refresh: string | undefined;
  let hanging = false;
  let refusing = 0;
  let refreshes = 0;
  let tokensBroken = false;
  let forbidding = false;
  const handler = createMcpHandler(() => toolServer(log, key, extra));

  const issue = () => {
    access = secret('access');
    refresh = secret('refresh');
    issued.push(access, refresh);

    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 };
  };

  const provider: Record<string, (request: Request, url: URL) => Promise<Response> | Response> = {
    '/.well-known/oauth-protected-resource/mcp': (_, { origin }) =>
      Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['issues'] }),
    '/.well-known/oauth-authorization-server': (_, { origin }) =>
      Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      }),
    '/register': async (request) => {
      const asked = z.looseObject({}).parse(await request.json());

      return Response.json({ ...asked, client_id: 'client-1' }, { status: 201 });
    },
    // The person agrees at once.
    '/authorize': (_, { searchParams }) => {
      const code = secret('code');
      issued.push(code);
      const redirect = searchParams.get('redirect_uri') ?? '';
      codes.set(code, { challenge: searchParams.get('code_challenge') ?? '', redirect });
      const back = new URL(redirect);
      back.search = new URLSearchParams({ code, state: searchParams.get('state') ?? '' }).toString();

      return Response.redirect(back.href);
    },
    '/token': async (request) => {
      if (tokensBroken) return new Response(null, { status: 503 });
      const form = new URLSearchParams(await request.text());
      const refused = Response.json({ error: 'invalid_grant' }, { status: 400 });

      if (form.get('grant_type') === 'refresh_token') {
        refreshes++;

        // Each refresh token is good once.
        return form.get('refresh_token') === refresh ? Response.json(issue()) : refused;
      }

      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const verifier = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');

      return code?.challenge === verifier && code.redirect === form.get('redirect_uri')
        ? Response.json(issue())
        : refused;
    },
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);

      if (hanging) return new Promise<Response>(() => {});
      if (refusing) return new Response(`Upstream says ${key}`, { status: refusing });
      const answer = oauth ? provider[url.pathname] : undefined;

      if (answer) return answer(request, url);
      if (url.pathname !== '/mcp') return new Response('Nothing here', { status: 404 });
      if (key !== undefined && request.headers.get('x-api-key') !== key) return new Response(null, { status: 401 });

      if (oauth && (!access || request.headers.get('authorization') !== `Bearer ${access}`))
        return new Response(null, {
          status: 401,
          headers: {
            'WWW-Authenticate': `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });

      if (forbidding)
        return new Response(null, {
          status: 403,
          headers: { 'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="issues:write"' },
        });

      return handler.fetch(request);
    },
  });

  return {
    ...log,
    requests,
    issued,
    port: server.port ?? 0,
    url: `http://127.0.0.1:${server.port}/mcp`,
    refreshes: () => refreshes,
    /** An access token, without a sign-in. */
    grant: () => issue().access_token,
    /** From now on the sign-in is good, but for nothing that is asked. */
    forbid: () => {
      forbidding = true;
    },
    /** Whether the provider fails when it is asked for a token. */
    breakTokens: (broken: boolean) => {
      tokensBroken = broken;
    },
    /** From now on it takes requests and never answers. */
    hang: () => {
      hanging = true;
    },
    /** From now on it answers with this HTTP status, or as usual for 0. */
    refuse: (status: number) => {
      refusing = status;
    },
    /** The access token runs out, and with `both` the refresh token too. */
    expire: (both = false) => {
      access = undefined;
      if (both) refresh = undefined;
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
      await handler.close();
    },
  };
}
