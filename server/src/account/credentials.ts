import { unescape } from 'node:querystring';

import { ModelProvider } from '@cloud-swe/protocol';
import {
  ModelCredentialParams,
  ModelCredentialStatus,
  SetModelCredentialRequest,
} from '@cloud-swe/protocol/credentials';
import { Cache, Effect, Exit } from 'effect';
import type { Hono } from 'hono';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';
import { sandboxDiskKey } from '../db/vault.ts';
import type { Env } from '../env.ts';
import { parse, parseBody } from '../lib/errors.ts';
import {
  appInstallations,
  GITHUB_TOKEN_MARGIN_MS,
  GitIdentity,
  mintInstallationToken,
  type TokenRequest,
} from './github.ts';

export const StoredModelCredential = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('api_key'), key: SetModelCredentialRequest.shape.key }),
  z.strictObject({ kind: z.literal('disabled') }),
]);

/**
 * How long the list of accounts the App is installed on is kept, so a new installation shows up, and how long any failed
 * lookup is, so callers fail fast while GitHub is failing instead of asking again.
 */
const GITHUB_MEMORY_MS = 30_000;

/** A GitHub lookup that fails with GitHub's own error. */
const ask = <T>(lookup: () => Promise<T>) => Effect.tryPromise({ try: lookup, catch: (error) => error });
const IDENTITY = 'github-identity';
const modelKeyName = (provider: ModelProvider) => `model:${provider}`;

// The settings that hold each provider's key until a client sets or deletes one.
const FALLBACK = {
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
} as const satisfies Record<ModelProvider, keyof Env>;

// The server's other keys that no text it passes on may hold.
const PLATFORM_KEYS = [
  'BOAT_API_KEY',
  'DOCKER_SANDBOX_TOKEN',
  'E2B_API_KEY',
  'FIRECRAWL_API_KEY',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'MASTER_KEY',
  'SANDBOX_HOST_DISK_KEY',
  'SANDBOX_HOST_TOKEN',
] as const satisfies ReadonlyArray<keyof Env>;

type CredentialEnv = Pick<
  Env,
  | (typeof FALLBACK)[ModelProvider]
  | (typeof PLATFORM_KEYS)[number]
  | 'GITHUB_APP_CLIENT_ID'
  | 'OTEL_EXPORTER_OTLP_HEADERS'
>;

/** The values in the trace service's headers, and each word of one: the key alone in `Bearer <key>`. */
const headerValues = (headers = ''): string[] =>
  headers.split(',').flatMap((header) => {
    const value = unescape(header.slice(header.indexOf('=') + 1)).trim();

    return [value, ...value.split(/\s+/)];
  });

export class Credentials {
  // Both in memory only, so no GitHub token is written to disk; a restart just mints a new one. Callers that ask at the
  // same time share one lookup.
  private readonly installations: Effect.Effect<Awaited<ReturnType<typeof appInstallations>>, unknown>;
  private readonly tokens: Cache.Cache<TokenRequest, Awaited<ReturnType<typeof mintInstallationToken>>, unknown>;
  private readonly db: StateDb;
  private readonly env: CredentialEnv;
  private readonly diskKey: string;

  constructor(db: StateDb, env: CredentialEnv) {
    this.db = db;
    this.env = env;
    this.diskKey = sandboxDiskKey(env.MASTER_KEY);
    this.installations = Effect.runSync(
      Effect.cachedWithTTL(
        ask(() => appInstallations(env)),
        GITHUB_MEMORY_MS,
      ),
    );
    this.tokens = Effect.runSync(
      Cache.makeWith((request: TokenRequest) => ask(() => mintInstallationToken(env, request)), {
        capacity: 100,
        timeToLive: Exit.match({
          onFailure: () => GITHUB_MEMORY_MS,
          onSuccess: ({ expires_at }) => Date.parse(expires_at) - Date.now() - GITHUB_TOKEN_MARGIN_MS,
        }),
      }),
    );
  }

  private model(provider: ModelProvider): { source: 'client' | 'server' | 'disabled' | 'none'; key?: string } {
    const name = modelKeyName(provider);
    const sealed = this.db.value(name);

    if (sealed) {
      const saved = decode(StoredModelCredential, this.db.vault.open(name, sealed));

      return saved.kind === 'api_key' ? { source: 'client', key: saved.key } : { source: 'disabled' };
    }

    const key = this.env[FALLBACK[provider]]?.trim();

    return key ? { source: 'server', key } : { source: 'none' };
  }

  modelKey(provider: ModelProvider): string | undefined {
    return this.model(provider).key;
  }

  /** Every key of the server and its providers, for taking them out of text (lib/redact.ts). */
  secrets(): string[] {
    const models = ModelProvider.options.map((provider) => this.modelKey(provider));
    const tracing = headerValues(this.env.OTEL_EXPORTER_OTLP_HEADERS);

    return [...models, ...tracing, ...PLATFORM_KEYS.map((name) => this.env[name]), this.diskKey].filter(
      (key) => key !== undefined,
    );
  }

  modelStatus(provider: ModelProvider) {
    const { source } = this.model(provider);

    return ModelCredentialStatus.parse({
      provider,
      source,
      configured: source === 'client' || source === 'server',
    });
  }

  saveModel(provider: ModelProvider, credential: z.infer<typeof StoredModelCredential>) {
    const name = modelKeyName(provider);
    this.db.setValue(name, this.db.vault.seal(name, encode(StoredModelCredential, credential)));
  }

  /** For the repository list: one token per account the App is installed on; empty when it is installed nowhere. */
  everyInstallationToken(): Promise<string[]> {
    return this.installations.pipe(
      Effect.flatMap((byLogin) =>
        Effect.forEach(byLogin.values(), ({ full }) => Cache.get(this.tokens, full), { concurrency: 'unbounded' }),
      ),
      Effect.map((minted) => minted.map(({ token }) => token)),
      Effect.runPromise,
    );
  }

  /**
   * For a sandbox, which acts on GitHub for one account: `owner`'s if the App is installed there, else the signed-in
   * account's, else any. The token covers every repository the App was given on that account, and reads every public
   * one. Unless the sandbox `mayPush`, the token only reads. Null when the App is installed nowhere.
   */
  githubAccess(
    owner: string | null,
    mayPush: boolean,
  ): Promise<{ account: string; token: string; expiresAt: number } | null> {
    const login = this.githubIdentity()?.login.toLowerCase();

    return this.installations.pipe(
      Effect.flatMap((byLogin) => {
        const account = [owner, login, ...byLogin.keys()].find((name) => name && byLogin.has(name));
        const tokens = account && byLogin.get(account);

        if (!account || !tokens) return Effect.succeed(null);

        return Cache.get(this.tokens, mayPush ? tokens.full : tokens.readOnly).pipe(
          Effect.map(({ token, expires_at }) => ({ account, token, expiresAt: Date.parse(expires_at) })),
        );
      }),
      Effect.runPromise,
    );
  }

  githubIdentity(): GitIdentity | undefined {
    const stored = this.db.value(IDENTITY);

    return stored && decode(GitIdentity, Buffer.from(stored).toString('utf8'));
  }

  setGitHubIdentity(identity: GitIdentity) {
    this.db.setValue(IDENTITY, Buffer.from(encode(GitIdentity, identity)));
  }
}

export function credentialRoutes(app: Hono, credentials: Credentials) {
  app.on(['GET', 'PUT', 'DELETE'], '/v1/credentials/models/:provider', async (c) => {
    const { provider } = parse(ModelCredentialParams, c.req.param(), 'unsupported_provider');
    c.header('Cache-Control', 'no-store');

    if (c.req.method === 'PUT')
      credentials.saveModel(provider, { kind: 'api_key', ...(await parseBody(c, SetModelCredentialRequest)) });
    // Remembered, so the key from the server's own settings doesn't come back in its place.
    else if (c.req.method === 'DELETE') credentials.saveModel(provider, { kind: 'disabled' });

    return c.json(credentials.modelStatus(provider));
  });
}
