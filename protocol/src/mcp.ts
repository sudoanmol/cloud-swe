import { z } from 'zod';

import { Timestamp } from './primitives.ts';

export const MCP_LIMITS = { servers: 20, headers: 50, valueLength: 8192, addressLength: 2048 } as const;

export const McpServerName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
  .brand<'McpServerName'>();

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1';

const Address = z.url().refine((address) => {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname, username, password } = new URL(address);

  return !username && !password && (protocol === 'https:' || (protocol === 'http:' && isLoopback(hostname)));
}, 'Use an https address, or http on localhost');

/** https, or http to a server on the same machine. A key goes in a header, never in the address's user info. */
export const McpUrl = Address.max(MCP_LIMITS.addressLength);

const text = z.string().max(MCP_LIMITS.valueLength);

/**
 * How to reach a server, over Streamable HTTP. With `headers` they are its key. One without any is signed in to with
 * OAuth if it asks.
 */
export const McpServerConfig = z.strictObject({
  url: McpUrl,
  headers: z
    .record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), text.regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/))
    .refine((headers) => Object.keys(headers).length <= MCP_LIMITS.headers)
    .default({}),
});

export type McpServerConfig = z.infer<typeof McpServerConfig>;

/** The client view. What a server is given to sign in never comes back, nor the rest of its address, which may hold it. */
export const McpServerView = z.strictObject({
  name: McpServerName,
  origin: z.string(),
  // `key`: from headers. `oauth`: signed in on the provider's page.
  auth: z.enum(['none', 'key', 'oauth']),
  // How many tools it offers, or null until it was first asked.
  tools: z.int().min(0).nullable(),
  updatedAt: Timestamp,
});

export type McpServerView = z.infer<typeof McpServerView>;

export const ListMcpServersResponse = z.strictObject({ servers: z.array(McpServerView).max(MCP_LIMITS.servers) });

export const McpServerParams = z.strictObject({ name: McpServerName });

/** What connecting to a server came to. `sign_in`: open `url` in a browser, sign in there, then test again. */
export const McpTestResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('connected'), tools: z.int().min(0) }),
  z.strictObject({ status: z.literal('sign_in'), url: Address.max(16_384) }),
  z.strictObject({ status: z.literal('failed'), message: z.string().min(1) }),
]);

export type McpTestResult = z.infer<typeof McpTestResult>;
