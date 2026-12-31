// Which models an account has: its providers say, each for the key or the sign-in that pays there.

import { ListModelsResponse, ModelProvider } from '@cloud-swe/protocol';
import type { Api, Model } from '@earendil-works/pi-ai';
import { Cache, Effect, Exit } from 'effect';
import type { Hono } from 'hono';
import { z } from 'zod';

import { logCallFailed } from '../lib/errors.ts';
import type { Services } from '../services.ts';
import type { Credentials } from './credentials.ts';
import { effortsOf, PROVIDERS } from './models.ts';

/** How long a provider's list is kept, and how long it isn't asked again after it gave none. */
const KEPT_MS = 600_000;
const FAILED_MS = 30_000;
const ANSWER_MS = 5_000;

/** The account at a provider. A list belongs to its secret, so a changed key never shows another one's. */
type Account = { provider: ModelProvider; secret: string };

/** How a provider is asked, and the IDs in its answer, the newest first. */
type List = { url: string; headers: (secret: string) => Record<string, string>; ids: (answer: unknown) => string[] };

const newestFirst = (models: readonly { id: string; since: number }[]) =>
  models.toSorted((one, other) => other.since - one.since).map(({ id }) => id);

const bearer = (secret: string) => ({ Authorization: `Bearer ${secret}` });

const Anthropic = z.object({ data: z.array(z.object({ id: z.string(), created_at: z.string() })) });
const Google = z.object({ models: z.array(z.object({ name: z.string() })) });
const OpenAi = z.object({ data: z.array(z.object({ id: z.string(), created: z.number() })) });
// It leaves the date out while the catalog that it takes it from is down.
const OpenCode = z.object({ data: z.array(z.object({ id: z.string(), release_date: z.string().optional() })) });
const ChatGpt = z.object({ models: z.array(z.object({ slug: z.string(), visibility: z.string() })) });

const openCode = (url: string): List => ({
  url,
  headers: (secret) => ({ ...bearer(secret), 'User-Agent': 'cloud-swe' }),
  ids: (answer) =>
    newestFirst(
      OpenCode.parse(answer).data.map(({ id, release_date: date }) => ({ id, since: date ? Date.parse(date) : 0 })),
    ),
});

const LISTS: Record<ModelProvider, List> = {
  anthropic: {
    url: 'https://api.anthropic.com/v1/models?limit=1000',
    headers: (secret) => ({ 'x-api-key': secret, 'anthropic-version': '2023-06-01' }),
    ids: (answer) =>
      newestFirst(
        Anthropic.parse(answer).data.map(({ id, created_at: created }) => ({ id, since: Date.parse(created) })),
      ),
  },
  google: {
    url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    headers: (secret) => ({ 'x-goog-api-key': secret }),
    // It gives no dates, and has its older models first. The previews, some of them for robots, come after all others.
    ids: (answer) =>
      Google.parse(answer)
        .models.map(({ name }) => name.replace(/^models\//, ''))
        .toReversed()
        .toSorted((one, other) => Number(one.includes('-preview')) - Number(other.includes('-preview'))),
  },
  openai: {
    url: 'https://api.openai.com/v1/models',
    headers: bearer,
    ids: (answer) => newestFirst(OpenAi.parse(answer).data.map(({ id, created }) => ({ id, since: created }))),
  },
  // The same address answers a sign-in with ChatGPT in another shape: the models of the plan, in the order of its picker.
  chatgpt: {
    url: 'https://api.openai.com/v1/models',
    headers: bearer,
    ids: (answer) =>
      ChatGpt.parse(answer)
        .models.filter(({ visibility }) => visibility === 'list')
        .map(({ slug }) => slug),
  },
  opencode: openCode('https://opencode.ai/inference/v1/models'),
  'opencode-go': openCode('https://opencode.ai/inference/go/v1/models'),
};

/** Asks a provider for the IDs of the account's models. What it says of a failure is never shown or logged. */
async function ask({ provider, secret }: Account): Promise<readonly string[]> {
  const { url, headers, ids } = LISTS[provider];
  let status = 0;

  try {
    // A redirect could take the key to another host.
    const response = await fetch(url, {
      headers: headers(secret),
      redirect: 'error',
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    ({ status } = response);
    if (!response.ok) throw new Error('No list');

    return ids(await response.json());
  } catch (error) {
    logCallFailed(provider, { reason: 'models', status });
    throw error;
  }
}

type Run = <A>(work: Effect.Effect<A>) => Promise<A>;

export class ModelLists {
  readonly #credentials: Pick<Credentials, 'modelCredential'>;
  readonly #run: Run;
  readonly #answers: Cache.Cache<Account, readonly string[], unknown>;
  /** Each provider's newest answer and whose it is, for when it gives none. */
  readonly #last = new Map<ModelProvider, { owner: unknown; ids: readonly string[] }>();

  /** `run` is another one only in a test, with a clock of its own. */
  constructor(credentials: Pick<Credentials, 'modelCredential'>, run: Run = Effect.runPromise) {
    this.#credentials = credentials;
    this.#run = run;
    this.#answers = Effect.runSync(
      Cache.makeWith((account: Account) => Effect.tryPromise({ try: () => ask(account), catch: (error) => error }), {
        capacity: ModelProvider.options.length,
        timeToLive: Exit.match({ onFailure: () => FAILED_MS, onSuccess: () => KEPT_MS }),
      }),
    );
  }

  /**
   * The models that the account has at a provider and the server can run; none without a key or a sign-in. A provider that
   * can't be asked now has the models it had before, or all that the server knows of there. That also goes for a sign-in
   * whose token has ended, until a chat renews it.
   */
  async of(provider: ModelProvider): Promise<readonly Model<Api>[]> {
    const credential = this.#credentials.modelCredential(provider);
    const secret = credential?.type === 'oauth' ? credential.access : credential?.key;

    if (!credential || !secret) return [];
    // A sign-in gets a new token every few days, and keeps the client that was made for it.
    const owner = credential.type === 'oauth' ? credential.clientId : secret;
    const known = PROVIDERS[provider].getModels();
    const before = () => {
      const last = this.#last.get(provider);

      return last && last.owner === owner ? last.ids : known.map(({ id }) => id);
    };
    const ids = await this.#run(
      Cache.get(this.#answers, { provider, secret }).pipe(
        Effect.tap((ids) => Effect.sync(() => this.#last.set(provider, { owner, ids }))),
        Effect.orElseSucceed(before),
      ),
    );

    return ids.flatMap((id) => known.find((model) => model.id === id) ?? []);
  }
}

export function modelRoutes(app: Hono, { credentials, modelLists }: Services) {
  app.get('/v1/models', async (c) => {
    c.header('Cache-Control', 'no-store');

    const providers = ModelProvider.options.map(async (provider) => ({
      provider,
      configured: credentials.modelStatus(provider).configured,
      models: (await modelLists.of(provider)).map((model) => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        efforts: effortsOf(model),
      })),
    }));

    return c.json(ListModelsResponse.parse({ providers: await Promise.all(providers) }));
  });
}
