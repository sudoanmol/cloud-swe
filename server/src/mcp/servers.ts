import { MCP_LIMITS, McpServerConfig, McpServerView } from '@cloud-swe/protocol/mcp';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';
import { failure, type Result, success } from '../lib/errors.ts';

/** A tool as its server lists it. Its output schema is left out: an answer that doesn't fit one is still an answer. */
export const McpTool = z.object({
  // Goes into the prompt and the names of traces.
  name: z.string().regex(/^[\w./-]{1,128}$/),
  description: z.string().default(''),
  inputSchema: z.record(z.string(), z.json()),
});

export type McpTool = z.infer<typeof McpTool>;

/** What the provider's sign-in gave: who this server is to it, and the tokens, which are gone once it refuses them. */
const Grant = z.object({
  client: z.looseObject({ client_id: z.string(), client_secret: z.string().optional() }),
  tokens: z
    .looseObject({ access_token: z.string(), token_type: z.string(), refresh_token: z.string().optional() })
    .optional(),
});

export type Grant = z.infer<typeof Grant>;

const StoredMcpServer = z.object({ config: McpServerConfig, grant: Grant.optional() });

type Row = {
  name: string;
  id: string;
  sealed: Uint8Array;
  tools: string | null;
  updated_at: string;
};

export type McpServer = {
  name: string;
  /** New with each configuration. */
  id: string;
  config: McpServerConfig;
  grant: Grant | undefined;
  /** What it last offered, or undefined until it was first asked. */
  tools: McpTool[] | undefined;
  updatedAt: string;
};

const Tools = z.array(McpTool);

// The ID a record is sealed under, so one server's record can't stand in for another's.
const sealName = (id: string) => `mcp:${id}`;

function view({ name, config, grant, tools, updatedAt }: McpServer): McpServerView {
  const signedIn = grant?.tokens ? 'oauth' : 'none';

  return McpServerView.parse({
    name,
    origin: new URL(config.url).origin,
    auth: Object.keys(config.headers).length > 0 ? 'key' : signedIn,
    tools: tools?.length ?? null,
    updatedAt,
  });
}

// A part of an address this long may be a key. Shorter ones are words such as `streamable-http`.
const LONG_PART = 20;

/** Every value of the server that no text may hold. */
export function secretsOf({ config, grant }: Pick<McpServer, 'config' | 'grant'>): string[] {
  const tokens = [grant?.tokens?.access_token, grant?.tokens?.refresh_token, grant?.client.client_secret];
  const { pathname, searchParams } = new URL(config.url);
  const path = pathname.split('/').filter((part) => part.length >= LONG_PART);

  return [
    // `Bearer <key>` and the key alone.
    ...Object.values(config.headers).flatMap((value) => [value, ...value.split(' ')]),
    ...searchParams.values(),
    ...path,
    ...tokens.filter((value) => value !== undefined),
  ];
}

/** The account's MCP servers as they are stored. */
export class McpServers {
  readonly #db: StateDb;

  constructor(db: StateDb) {
    this.#db = db;
  }

  #open({ name, id, sealed, tools, updated_at }: Row): McpServer {
    const { config, grant } = decode(StoredMcpServer, this.#db.vault.open(sealName(id), sealed));

    return {
      name,
      id,
      config,
      grant,
      tools: tools === null ? undefined : decode(Tools, tools),
      updatedAt: updated_at,
    };
  }

  all(): McpServer[] {
    return this.#db.sql
      .query<Row, []>('SELECT * FROM mcp_servers ORDER BY name')
      .all()
      .map((row) => this.#open(row));
  }

  /** Whether the agent has no server to use. Read before each model request, so it opens none. */
  isEmpty = (): boolean => this.#db.sql.query('SELECT 1 FROM mcp_servers').get() === null;

  /** Whether a server is known to offer a tool of this name. Opens none either. */
  offers = (tool: string): boolean =>
    this.#db.sql
      .query("SELECT 1 FROM mcp_servers, json_each(mcp_servers.tools) WHERE json_extract(value, '$.name') = ?")
      .get(tool) !== null;

  named(name: string): McpServer | undefined {
    const row = this.#db.sql.query<Row, [string]>('SELECT * FROM mcp_servers WHERE name = ?').get(name);

    return row ? this.#open(row) : undefined;
  }

  /** The ID of its configuration, also when that can't be opened, as after a change of the master key. */
  idOf = (name: string): string | undefined =>
    this.#db.sql.query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE name = ?').get(name)?.id;

  /** The server while it still has the configuration `id`. */
  configured(id: string): McpServer | undefined {
    const row = this.#db.sql.query<Row, [string]>('SELECT * FROM mcp_servers WHERE id = ?').get(id);

    return row ? this.#open(row) : undefined;
  }

  views = (): McpServerView[] => this.all().map(view);

  view(name: string): Result<McpServerView> {
    const server = this.named(name);

    return server ? success(view(server)) : failure('mcp_server_not_found');
  }

  /** Adds a server, or replaces the one of that name with all that was known of it. */
  put(name: string, config: McpServerConfig): Result<McpServerView> {
    const { sql, vault } = this.#db;
    const id = crypto.randomUUID();
    const sealed = vault.seal(sealName(id), encode(StoredMcpServer, { config }));

    return this.#db.transaction(() => {
      const others = sql.query('SELECT 1 FROM mcp_servers WHERE name <> ?').all(name);

      if (others.length >= MCP_LIMITS.servers) return failure('mcp_server_limit');

      sql
        .query('INSERT OR REPLACE INTO mcp_servers (name, id, sealed, updated_at) VALUES (?, ?, ?, ?)')
        .run(name, id, sealed, new Date().toISOString());

      return this.view(name);
    });
  }

  delete(name: string): Result<null> {
    const { changes } = this.#db.sql.query('DELETE FROM mcp_servers WHERE name = ?').run(name);

    return changes > 0 ? success(null) : failure('mcp_server_not_found');
  }

  saveTools(id: string, tools: McpTool[]) {
    this.#db.sql.query('UPDATE mcp_servers SET tools = ? WHERE id = ?').run(encode(Tools, tools), id);
  }

  saveGrant(id: string, grant: Grant | undefined) {
    const { sql, vault } = this.#db;

    this.#db.transaction(() => {
      const server = this.configured(id);

      if (!server) return;
      const record = encode(StoredMcpServer, { config: server.config, grant });
      sql.query('UPDATE mcp_servers SET sealed = ? WHERE id = ?').run(vault.seal(sealName(id), record), id);
    });
  }
}

/** Every server's, for taking them out of text (lib/redact.ts). */
export const mcpSecrets = (db: StateDb): string[] => new McpServers(db).all().flatMap(secretsOf);
