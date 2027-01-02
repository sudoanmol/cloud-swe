import { unescape } from 'node:querystring';

import { ModelProvider } from '@cloud-swe/protocol';
import {
  ModelCredentialParams,
  ModelCredentialStatus,
  SetModelCredentialRequest,
} from '@cloud-swe/protocol/credentials';
import type { Credential, CredentialStore, OAuthCredential } from '@earendil-works/pi-ai';
import { ModelsError } from '@earendil-works/pi-ai/utils/models-error';
import { Cache, Effect, Exit } from 'effect';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';
import { sandboxDiskKey } from '../db/vault.ts';
import type { Env } from '../env.ts';
import { oneAtATime, timeoutSignal } from '../lib/concurrency.ts';
import { logCallFailed, parse, refusal } from '../lib/errors.ts';
import { type Handler, parseBody, type Routes } from '../lib/http.ts';
import type { Services } from '../services.ts';
import {
  appInstallations,
  GITHUB_TOKEN_MARGIN_MS,
  GitIdentity,
  mintInstallationToken,
  type TokenRequest,
} from './github.ts';

/** A sign-in with ChatGPT, in pi-ai's words. */
const Tokens = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  /** When the access token has to be renewed, in milliseconds. */
  expires: z.number(),
  clientId: z.string().min(1),
  scopes: z.array(z.string()),
});

export const StoredModelCredential = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('api_key'), key: SetModelCredentialRequest.shape.key }),
  z.strictObject({ kind: z.literal('tokens'), ...Tokens.shape }),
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

// The settings that hold each provider's key until a client sets or deletes one. Only a client signs in with ChatGPT.
const FALLBACK = {
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  'opencode-go': 'OPENCODE_API_KEY',
} as const satisfies Record<Exclude<ModelProvider, 'chatgpt'>, keyof Env>;

/** The HTTP status in pi-ai's error about OpenAI's sign-in, whose text may never be shown or logged. */
export function tokenStatus(error: unknown): number | undefined {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const status = /token request failed \((\d{3})\)/.exec(cause instanceof Error ? cause.message : '')?.[1];

  return status ? Number(status) : undefined;
}

// OpenAI's directory of its sign-in addresses, which names the one that takes a token back.
const OPENAI_ADDRESSES = 'https://auth.openai.com/.well-known/openid-configuration';
const REVOKE_MS = 10_000;

/** Has OpenAI forget a sign-in. It counts here no more either way. */
async function revoke({ refresh, clientId }: z.infer<typeof Tokens>): Promise<void> {
  const signal = timeoutSignal(REVOKE_MS);

  try {
    const addresses = await (await fetch(OPENAI_ADDRESSES, { signal })).json();
    const { revocation_endpoint: address } = z.object({ revocation_endpoint: z.url() }).parse(addresses);
    const body = new URLSearchParams({ token: refresh, token_type_hint: 'refresh_token', client_id: clientId });
    const { ok, status } = await fetch(address, { method: 'POST', body, signal });
    if (!ok) logCallFailed('chatgpt', { reason: 'sign_out', status });
  } catch {
    logCallFailed('chatgpt', { reason: 'sign_out', status: 0 });
  }
}

// The server's other keys that no text it passes on may hold.
const PLATFORM_KEYS = [
  'BOAT_API_KEY',
  'DOCKER_SANDBOX_TOKEN',
  'FIRECRAWL_API_KEY',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'INSTABOX_API_KEY',
  'MASTER_KEY',
] as const satisfies ReadonlyArray<keyof Env>;

type CredentialEnv = Pick<
  Env,
  | (typeof FALLBACK)[keyof typeof FALLBACK]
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
  private readonly forgetInstallations: Effect.Effect<void>;
  private readonly tokens: Cache.Cache<TokenRequest, Awaited<ReturnType<typeof mintInstallationToken>>, unknown>;
  private readonly db: StateDb;
  private readonly env: CredentialEnv;
  private readonly diskKey: string;
  private readonly inTurn = oneAtATime();

  constructor(db: StateDb, env: CredentialEnv) {
    this.db = db;
    this.env = env;
    this.diskKey = sandboxDiskKey(env.MASTER_KEY);
    [this.installations, this.forgetInstallations] = Effect.runSync(
      Effect.cachedInvalidateWithTTL(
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

  private model(provider: ModelProvider): {
    source: 'client' | 'server' | 'disabled' | 'none';
    credential?: Credential;
  } {
    const name = modelKeyName(provider);
    const sealed = this.db.value(name);

    if (sealed) {
      const saved = decode(StoredModelCredential, this.db.vault.open(name, sealed));

      if (saved.kind === 'disabled') return { source: 'disabled' };

      return {
        source: 'client',
        credential:
          saved.kind === 'api_key' ? { type: 'api_key', key: saved.key } : { ...Tokens.parse(saved), type: 'oauth' },
      };
    }

    const key = provider === 'chatgpt' ? undefined : this.env[FALLBACK[provider]]?.trim();

    return key ? { source: 'server', credential: { type: 'api_key', key } } : { source: 'none' };
  }

  /** What pays for a provider's models: its key, or the tokens of a sign-in, which may have to be renewed first. */
  modelCredential(provider: ModelProvider): Credential | undefined {
    return this.model(provider).credential;
  }

  /** Saves a sign-in with ChatGPT. */
  signIn(tokens: OAuthCredential): Promise<void> {
    return this.inTurn('chatgpt', async () => this.saveModel('chatgpt', { kind: 'tokens', ...Tokens.parse(tokens) }));
  }

  /** Forgets the sign-in with ChatGPT, here first and then at OpenAI. */
  async signOut(): Promise<void> {
    const tokens = await this.inTurn('chatgpt', async () => {
      const { data } = Tokens.safeParse(this.modelCredential('chatgpt'));
      this.saveModel('chatgpt', { kind: 'disabled' });

      return data;
    });

    if (tokens) await revoke(tokens);
  }

  /**
   * Renews the tokens of the sign-in with ChatGPT, for every chat at once: OpenAI takes each refresh token a single time.
   * One that it no longer takes ends the sign-in, and the person has to do it again.
   */
  renew(change: Parameters<CredentialStore['modify']>[1]): Promise<Credential | undefined> {
    return this.inTurn('chatgpt', async () => {
      const before = this.modelCredential('chatgpt');

      try {
        const after = await change(before);
        if (!after) return before;
        this.saveModel('chatgpt', { kind: 'tokens', ...Tokens.parse(after) });

        return after;
      } catch (error) {
        // A request that was stopped before it asked OpenAI.
        if (!(error instanceof ModelsError)) throw error;
        const status = tokenStatus(error);
        logCallFailed('chatgpt', { reason: 'renewal', status });
        if (status !== 400 && status !== 401) throw error;
        this.saveModel('chatgpt', { kind: 'disabled' });

        return undefined;
      }
    });
  }

  /** Once a renewal that goes on has saved its tokens: OpenAI no longer takes the ones before. */
  settled(): Promise<void> {
    return this.inTurn('chatgpt', async () => {});
  }

  /** Every key of the server and its providers, for taking them out of text (lib/redact.ts). */
  secrets(): string[] {
    const models = ModelProvider.options.flatMap((provider) => {
      const credential = this.modelCredential(provider);

      return credential?.type === 'oauth' ? [credential.access, credential.refresh] : [credential?.key];
    });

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

  /** The accounts the App is installed on now, which every other lookup then knows too. */
  installedOn(): Promise<string[]> {
    return this.forgetInstallations.pipe(
      Effect.andThen(this.installations),
      Effect.map((byLogin) => [...byLogin.keys()]),
      Effect.runPromise,
    );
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

export function credentialRoutes({ credentials, chatGpt }: Services): Routes {
  const handler: Handler = async (request) => {
    const { method, params } = request;
    const { provider } = parse(ModelCredentialParams, params, 'unsupported_provider');

    if (provider === 'chatgpt') {
      // It is signed in to (chatgpt.ts).
      if (method === 'PUT') throw refusal('unsupported_provider');
      if (method === 'DELETE') await chatGpt.signOut();
    } else if (method === 'PUT')
      credentials.saveModel(provider, { kind: 'api_key', ...(await parseBody(request, SetModelCredentialRequest)) });
    // Remembered, so the key from the server's own settings doesn't come back in its place.
    else if (method === 'DELETE') credentials.saveModel(provider, { kind: 'disabled' });

    return Response.json(credentials.modelStatus(provider));
  };

  return { '/v1/credentials/models/:provider': { GET: handler, PUT: handler, DELETE: handler } };
}
