import { type McpServerConfig, McpTestResult } from '@cloud-swe/protocol/mcp';
import type { JsonObject } from '@earendil-works/pi-ai';
import {
  type CallToolResult,
  Client,
  ProtocolError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { Cache, Effect, Exit, RcMap, Scope } from 'effect';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { untilAborted, waitAtMost } from '../lib/concurrency.ts';
import { failure, logCallFailed, logFault, type Result, success } from '../lib/errors.ts';
import { redactKnown } from '../lib/redact.ts';
import { boundedFetch } from './bounded-fetch.ts';
import { callFailure, connectFailure, McpFailure } from './failures.ts';
import { catalogText } from './listing.ts';
import { McpSignIns, SignInNeeded } from './oauth.ts';
import { type McpServer, McpServers, McpTool, secretsOf } from './servers.ts';

/** A connection nobody uses is closed after this long. */
const IDLE = '5 minutes';

/** How long a list of tools counts as new, and how long a server that failed is not asked again. */
const LIST_MEMORY = '10 minutes';
const FAILURE_MEMORY = '30 seconds';

// How long a server is given to end its side of a connection, and how long this server's own end waits for all of them.
const GOODBYE_MS = 2000;
const CLOSE_MS = 5000;

const ask = <T>(work: (signal: AbortSignal) => Promise<T>) => Effect.tryPromise({ try: work, catch: (error) => error });

/** The account's MCP servers and the connections to them. One is only connected to when it is first used. */
export class Mcp {
  readonly servers: McpServers;
  readonly #env: Env;
  readonly #signIns: McpSignIns;
  // Both by a server's configuration, so a changed one starts afresh.
  readonly #connections: RcMap.RcMap<string, Client, unknown>;
  readonly #lists: Cache.Cache<string, McpTool[], McpFailure>;
  readonly #scope = Effect.runSync(Scope.make());

  constructor(db: StateDb, env: Env) {
    this.#env = env;
    this.servers = new McpServers(db);
    this.#signIns = new McpSignIns(env, this.servers);

    this.#connections = Effect.runSync(
      RcMap.make({ lookup: (id: string) => this.#connect(id), idleTimeToLive: IDLE }).pipe(Scope.provide(this.#scope)),
    );

    this.#lists = Effect.runSync(
      Cache.makeWith((id: string) => this.#list(id), {
        capacity: 100,
        timeToLive: Exit.match({ onFailure: () => FAILURE_MEMORY, onSuccess: () => LIST_MEMORY }),
      }),
    );
  }

  #transport({ id, name, config }: McpServer) {
    const hasKey = Object.keys(config.headers).length > 0;

    return new StreamableHTTPClientTransport(new URL(config.url), {
      // Never both: a sign-in's requests to the provider would carry the headers too.
      ...(hasKey
        ? { fetch: boundedFetch, requestInit: { headers: config.headers } }
        : this.#signIns.connection(id, name)),
      onInsufficientScope: 'throw',
    });
  }

  #connect(id: string): Effect.Effect<Client, unknown, Scope.Scope> {
    return Effect.suspend(() => {
      const server = this.servers.configured(id);

      if (!server) return Effect.fail(new McpFailure('It was removed or changed.'));
      const transport = this.#transport(server);

      const client = new Client(
        { name: 'cloud-swe', version: '1' },
        {
          // Its log lines can quote a server's answers.
          logger: {},
          versionNegotiation: { mode: 'auto' },
        },
      );

      const close = async () => {
        client.onclose = undefined;
        await waitAtMost(GOODBYE_MS, () => transport.terminateSession());
        await client.close();
      };

      return Effect.addFinalizer(() => Effect.ignore(ask(close))).pipe(
        Effect.andThen(ask((signal) => client.connect(transport, { signal }))),
        Effect.timeout(this.#env.MCP_CONNECT_MS),
        Effect.map(() => {
          // It hung up. The next call connects again.
          client.onclose = () => this.#drop(id);

          return client;
        }),
      );
    });
  }

  /** Lets go of a connection. It closes once the calls on it have ended. */
  #drop(id: string) {
    Effect.runFork(RcMap.invalidate(this.#connections, id));
  }

  /** Runs `work` on the server's connection, made first if there is none. */
  #use<T>(id: string, work: (client: Client, signal: AbortSignal) => Promise<T>): Effect.Effect<T, McpFailure> {
    return RcMap.get(this.#connections, id).pipe(
      Effect.mapError(connectFailure),
      Effect.flatMap((client) => ask((signal) => work(client, signal)).pipe(Effect.mapError(callFailure))),
      // It may be the connection that is broken, so none is kept that has failed.
      Effect.tapError(({ cause }) => {
        logCallFailed('mcp', { server: id, reason: cause instanceof Error ? cause.name : 'unknown' });

        return RcMap.invalidate(this.#connections, id);
      }),
      Effect.scoped,
    );
  }

  #list(id: string): Effect.Effect<McpTool[], McpFailure> {
    const timeout = this.#env.MCP_CONNECT_MS;

    return this.#use(id, (client, signal) => client.listTools({}, { signal, timeout, cacheMode: 'refresh' })).pipe(
      Effect.map((listed) => {
        const server = this.servers.configured(id);

        if (!server) return [];
        const secrets = secretsOf(server);

        // One that is malformed, or whose name can't be shown, is left out rather than all of them.
        const tools = listed.tools.flatMap((tool) => {
          const clean = McpTool.safeParse(JSON.parse(redactKnown(JSON.stringify(tool), secrets)));

          return clean.success ? [clean.data] : [];
        });

        this.servers.saveTools(id, tools);

        return tools;
      }),
    );
  }

  /**
   * What a server offers. A list from before is given at once, and asked for again in the background when it is old, so
   * only a server that was never listed is waited for. Throws an McpFailure.
   */
  async tools({ id, tools }: McpServer, signal: AbortSignal): Promise<McpTool[]> {
    const list = Cache.get(this.#lists, id);

    if (!tools) return untilAborted(Effect.runPromise(list), signal);
    Effect.runFork(Effect.ignore(list));

    return tools;
  }

  /** One tool of a server, looked for in a new list when the known one doesn't have it. Throws an McpFailure. */
  async tool(server: McpServer, name: string, signal: AbortSignal): Promise<McpTool | undefined> {
    const named = (tools: McpTool[]) => tools.find((tool) => tool.name === name);
    const known = named(await this.tools(server, signal));

    return known ?? named(await untilAborted(Effect.runPromise(Cache.refresh(this.#lists, server.id)), signal));
  }

  /** Calls a tool, once. Throws an McpFailure, which says whether the tool may have run. */
  call(id: string, tool: McpTool, args: JsonObject, signal: AbortSignal): Promise<CallToolResult> {
    const timeout = this.#env.MCP_CALL_MS;
    // With the definition at hand the SDK never lists the tools and calls again by itself.
    const toolDefinition = { ...tool, inputSchema: { ...tool.inputSchema, type: 'object' as const } };

    const called = this.#use(id, async (client, stopped) => {
      try {
        return await client.callTool(
          { name: tool.name, arguments: args },
          { signal: stopped, timeout, maxTotalTimeout: timeout, toolDefinition },
        );
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;

        // An answer like any other: what was wrong with the call, in the server's words.
        return { content: [{ type: 'text' as const, text: error.message }], isError: true };
      }
    });

    return Effect.runPromise(called, { signal });
  }

  /** What a chat is told at its start of the tools there are, from what is stored. Undefined without a server. */
  catalog = (): string | undefined => catalogText(this.servers.all(), Boolean(this.#env.FIRECRAWL_API_KEY?.trim()));

  /** Applies a change to a server, and lets go of the connection to it as it was. */
  #changed<T>(name: string, change: () => Result<T>): Result<T> {
    const before = this.servers.idOf(name);
    const result = change();
    if (before !== undefined && result.ok) this.#drop(before);

    return result;
  }

  put = (name: string, config: McpServerConfig) => this.#changed(name, () => this.servers.put(name, config));

  delete = (name: string) => this.#changed(name, () => this.servers.delete(name));

  /** Connects to a server afresh and lists its tools. One that wants a sign-in gets one started. */
  async test(name: string): Promise<Result<McpTestResult>> {
    const server = this.servers.named(name);

    if (!server) return failure('mcp_server_not_found');
    this.#drop(server.id);

    try {
      const tools = await Effect.runPromise(Cache.refresh(this.#lists, server.id));

      return success({ status: 'connected', tools: tools.length });
    } catch (error) {
      const { message, cause } = connectFailure(error);

      if (!(cause instanceof SignInNeeded)) return success({ status: 'failed', message });

      try {
        const url = await this.#signIns.start(server.id, name, server.config.url, cause.challenge);

        return success(McpTestResult.parse({ status: 'sign_in', url }));
      } catch (failed) {
        logFault('MCP sign-in could not start', failed);

        return success({
          status: 'failed',
          message: 'It wants a sign-in, but none could be started there. Add it with a key instead.',
        });
      }
    }
  }

  /** Ends a sign-in with what the provider's page came back with. Returns whether the server is signed in now. */
  async finishSignIn(name: string, answer: { code: string; state: string; iss?: string }): Promise<boolean> {
    const server = this.servers.named(name);

    if (!server) return false;

    try {
      if (!(await this.#signIns.finish(server.id, name, server.config.url, answer))) return false;
    } catch (error) {
      logFault('MCP sign-in failed', error);

      return false;
    }

    // It failed for want of this sign-in, which it must not remember.
    Effect.runSync(Cache.invalidate(this.#lists, server.id));
    this.#drop(server.id);

    return true;
  }

  /** Closes every connection, within a few seconds. */
  close = () => waitAtMost(CLOSE_MS, () => Effect.runPromise(Scope.close(this.#scope, Exit.void)));
}
