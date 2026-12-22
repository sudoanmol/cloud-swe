/**
 * Path: server/src/models.ts
 * Used by: server/src/app.ts, server/src/sessions/{controller,create,models,setup}.ts.
 * Purpose: The model catalog: each provider's allowlisted models as Pi knows them, the usable context and efforts each has, the configured default, and GET /v1/models.
 */

import { ListModelsResponse, MODEL_IDS, ModelChoice, ModelProvider, ThinkingEffort } from '@cloud-swe/protocol';
import { type Api, clampThinkingLevel, getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai';
import type { Provider } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Hono } from 'hono';

import type { Env } from './env.ts';
import type { Services } from './services.ts';

// Every request carries the whole conversation, so Pi compacts against this instead of a larger catalog window. It is the
// size Claude Code compacts its own 1M models at; an OpenAI model's 272K window is already under it.
const USABLE_CONTEXT_TOKENS = 400_000;

/** A provider with each of its models changed by `change`. */
function withModels<TApi extends Api>(
  provider: Provider<TApi>,
  change: (model: Model<TApi>) => Model<TApi>,
): Provider<TApi> {
  const models = provider.getModels().map(change);

  return { ...provider, getModels: () => models };
}

const capped = <TApi extends Api>(model: Model<TApi>): Model<TApi> => ({
  ...model,
  contextWindow: Math.min(model.contextWindow, USABLE_CONTEXT_TOKENS),
});

/**
 * The providers as sessions run them: the context capped, and Anthropic's message threads off. A thread keeps the
 * conversation at Anthropic so the next request can send only what is new. Tokens and price stay the same, so every
 * request carries its whole conversation and depends on nothing kept elsewhere.
 */
export const PROVIDERS = {
  anthropic: withModels(anthropicProvider(), (model) => ({
    ...capped(model),
    compat: { ...model.compat, supportsMessageThreads: false },
  })),
  google: withModels(googleProvider(), capped),
  openai: withModels(openaiProvider(), capped),
} satisfies Record<ModelProvider, Provider>;

/** An allowlisted model. Throws for an ID Pi's catalog lacks, which only a wrong allowlist can cause. */
function requireModel(provider: ModelProvider, id: string): Model<Api> {
  const model: Model<Api> | undefined = PROVIDERS[provider].getModels().find((listed) => listed.id === id);

  if (!model) throw new Error(`Pi's catalog has no ${provider} model ${id}`);

  return model;
}

/** The efforts a model takes, among those a client may choose. */
const effortsOf = (model: Model<Api>): ThinkingEffort[] => {
  const supported = new Set<string>(getSupportedThinkingLevels(model));

  return ThinkingEffort.options.filter((effort) => supported.has(effort));
};

/** Whether the chosen model takes the chosen effort; a choice that names none always fits. */
export const fitsModel = ({ provider, id, effort }: ModelChoice): boolean =>
  effort === undefined || effortsOf(requireModel(provider, id)).includes(effort);

/** The effort a session keeps when it moves to a model: the same one, or the nearest the model takes. */
export const nearestEffort = ({ provider, id }: ModelChoice, effort: ThinkingEffort): ThinkingEffort =>
  ThinkingEffort.parse(clampThinkingLevel(requireModel(provider, id), effort));

/** The configured default model, whose provider is the one that lists it. */
export function configuredModel(id: Env['MODEL_ID']): ModelChoice {
  for (const provider of ModelProvider.options) {
    const { data } = ModelChoice.safeParse({ provider, id });

    if (data) return data;
  }

  throw new Error(`No provider lists the model ${id}`);
}

export function modelRoutes(app: Hono, { credentials }: Services) {
  app.get('/v1/models', (c) => {
    c.header('Cache-Control', 'no-store');

    return c.json(
      ListModelsResponse.parse({
        providers: ModelProvider.options.map((provider) => ({
          provider,
          configured: credentials.modelStatus(provider).configured,
          models: MODEL_IDS[provider].map((id) => {
            const model = requireModel(provider, id);

            return { id, name: model.name, contextWindow: model.contextWindow, efforts: effortsOf(model) };
          }),
        })),
      }),
    );
  });
}
