/**
 * Path: server/src/credentials.ts
 * Used by: server/src/{app,services}.ts, server/src/sandbox/host.ts, server/src/sessions/{host,models}.ts.
 * Purpose: The account's credentials and their /v1/credentials routes: each provider's model key, the GitHub identity, and the GitHub App tokens, which are cached in memory only. Never exposes a key or token through the API.
 */

import type { ModelProvider } from '@cloud-swe/protocol';
import {
  GitIdentity,
  ModelCredentialParams,
  ModelCredentialStatus,
  SetModelCredentialRequest,
  StoredModelCredential,
} from '@cloud-swe/protocol/credentials';
import { Cache, Effect, Exit } from 'effect';
import type { Hono } from 'hono';

import { decode, encode, type StateDb } from './db/state.ts';
import type { Env } from './env.ts';
import { apiError } from './errors.ts';
import { appInstallations, GITHUB_TOKEN_MARGIN_MS, mintInstallationToken } from './github.ts';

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

type CredentialEnv = Pick<Env, (typeof FALLBACK)[ModelProvider] | 'GITHUB_APP_CLIENT_ID' | 'GITHUB_APP_PRIVATE_KEY'>;

export class Credentials {
  // Both in memory only, so no GitHub token is written to disk; a restart just mints a new one. Callers that ask at the
  // same time share one lookup.
  private readonly installations: Effect.Effect<Map<string, number>, unknown>;
  private readonly tokens: Cache.Cache<number, Awaited<ReturnType<typeof mintInstallationToken>>, unknown>;
  private readonly db: StateDb;
  private readonly env: CredentialEnv;

  constructor(db: StateDb, env: CredentialEnv) {
    this.db = db;
    this.env = env;
    this.installations = Effect.runSync(
      Effect.cachedWithTTL(
        ask(() => appInstallations(env)),
        GITHUB_MEMORY_MS,
      ),
    );
    this.tokens = Effect.runSync(
      Cache.makeWith((installation: number) => ask(() => mintInstallationToken(env, installation)), {
        capacity: 100,
        timeToLive: Exit.match({
          onFailure: () => GITHUB_MEMORY_MS,
          onSuccess: ({ expires_at }) => Date.parse(expires_at) - Date.now() - GITHUB_TOKEN_MARGIN_MS,
        }),
      }),
    );
  }

  private value(key: string) {
    return this.db.sql.query<{ value: Uint8Array }, [string]>('SELECT value FROM kv WHERE key = ?').get(key)?.value;
  }

  private setValue(key: string, value: Uint8Array) {
    this.db.sql.query('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(key, value);
  }

  private model(provider: ModelProvider): { source: 'client' | 'worker' | 'disabled' | 'none'; key?: string } {
    const name = modelKeyName(provider);
    const sealed = this.value(name);

    if (sealed) {
      const saved = decode(StoredModelCredential, this.db.vault.open(name, sealed));

      return saved.kind === 'api_key' ? { source: 'client', key: saved.key } : { source: 'disabled' };
    }

    const key = this.env[FALLBACK[provider]]?.trim();

    return key ? { source: 'worker', key } : { source: 'none' };
  }

  modelKey(provider: ModelProvider): string | undefined {
    return this.model(provider).key;
  }

  modelStatus(provider: ModelProvider) {
    const { source } = this.model(provider);

    return ModelCredentialStatus.parse({
      provider,
      source,
      configured: source === 'client' || source === 'worker',
    });
  }

  setModelKey(provider: ModelProvider, { key }: SetModelCredentialRequest) {
    const name = modelKeyName(provider);
    this.setValue(name, this.db.vault.seal(name, encode(StoredModelCredential, { kind: 'api_key', key })));

    return this.modelStatus(provider);
  }

  /** Remembers the deletion, so the key from the server's own settings doesn't come back in its place. */
  deleteModelKey(provider: ModelProvider) {
    const name = modelKeyName(provider);
    this.setValue(name, this.db.vault.seal(name, encode(StoredModelCredential, { kind: 'disabled' })));

    return this.modelStatus(provider);
  }

  /** For the repository list: one token per account the App is installed on; empty when it is installed nowhere. */
  everyInstallationToken(): Promise<string[]> {
    return this.installations.pipe(
      Effect.flatMap((byLogin) =>
        Effect.forEach(byLogin.values(), (id) => Cache.get(this.tokens, id), { concurrency: 'unbounded' }),
      ),
      Effect.map((minted) => minted.map(({ token }) => token)),
      Effect.runPromise,
    );
  }

  /**
   * For a sandbox, which acts on GitHub for one account: `owner`'s if the App is installed there, else the signed-in
   * account's, else any. The token covers every repository the App was given on that account, and reads every public
   * one. Null when the App is installed nowhere.
   */
  githubAccess(owner: string | null): Promise<{ account: string; token: string; expiresAt: number } | null> {
    const login = this.githubIdentity()?.login.toLowerCase();

    return this.installations.pipe(
      Effect.flatMap((byLogin) => {
        const account = [owner, login, ...byLogin.keys()].find((name) => name && byLogin.has(name));
        const id = account && byLogin.get(account);

        if (!account || !id) return Effect.succeed(null);

        return Cache.get(this.tokens, id).pipe(
          Effect.map(({ token, expires_at }) => ({ account, token, expiresAt: Date.parse(expires_at) })),
        );
      }),
      Effect.runPromise,
    );
  }

  githubIdentity(): GitIdentity | undefined {
    const stored = this.value(IDENTITY);

    return stored && decode(GitIdentity, Buffer.from(stored).toString('utf8'));
  }

  setGitHubIdentity(identity: GitIdentity) {
    this.setValue(IDENTITY, Buffer.from(encode(GitIdentity, identity)));
  }
}

export function credentialRoutes(app: Hono, credentials: Credentials) {
  app.on(['GET', 'PUT', 'DELETE'], '/v1/credentials/models/:provider', async (c) => {
    const params = ModelCredentialParams.safeParse(c.req.param());

    if (!params.success) return apiError('unsupported_provider');
    const { provider } = params.data;
    c.header('Cache-Control', 'no-store');

    if (c.req.method === 'GET') return c.json(credentials.modelStatus(provider));

    if (c.req.method === 'DELETE') return c.json(credentials.deleteModelKey(provider));
    const parsed = SetModelCredentialRequest.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) return apiError('invalid_request');

    return c.json(credentials.setModelKey(provider, parsed.data));
  });
}
