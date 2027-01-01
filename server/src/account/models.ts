import { type ApiErrorCode, type ModelChoice, ModelProvider, ThinkingEffort } from '@cloud-swe/protocol';
import {
  type Api,
  type AssistantMessageEvent,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Model,
} from '@earendil-works/pi-ai';
import type { Provider } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { opencodeProvider } from '@earendil-works/pi-ai/providers/opencode';
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { z } from 'zod';

// Every request carries the whole conversation, so the harness compacts against this instead of a larger catalog window.
// It is the size Claude Code compacts its own 1M models at.
const USABLE_CONTEXT_TOKENS = 400_000;
// Above this OpenAI's models cost more for the whole request. OpenCode offers them with a larger window than OpenAI does.
const OPENAI_CONTEXT_TOKENS = 272_000;

/**
 * A model as sessions run it: the context capped, and Anthropic's message threads off. A thread keeps the conversation at
 * Anthropic so the next request can send only what is new. Tokens and price stay the same, so every request carries its
 * whole conversation and depends on nothing kept elsewhere.
 */
const asRun = (model: Model<Api>): Model<Api> => ({
  ...model,
  contextWindow: Math.min(
    model.contextWindow,
    model.api === 'openai-responses' ? OPENAI_CONTEXT_TOKENS : USABLE_CONTEXT_TOKENS,
  ),
  ...(model.api === 'anthropic-messages' && { compat: { ...model.compat, supportsMessageThreads: false } }),
});

// What Google's documentation says to send for a call that none of its own models made.
const FOREIGN_CALL = 'skip_thought_signature_validator';

const Part = z.looseObject({ functionCall: z.unknown().optional(), thoughtSignature: z.string().optional() });
const Content = z.looseObject({ parts: z.array(Part).optional() });
const GoogleRequest = z.looseObject({ contents: z.array(Content) });

/**
 * Google refuses a request when an answer of the current turn begins its calls with one that has no signature. After a
 * change of model in the middle of a run the calls are another model's, and pi-ai sends those without.
 */
function signForeignCalls(payload: unknown) {
  const request = GoogleRequest.parse(payload);

  for (const { parts = [] } of request.contents) {
    const first = parts.find((part) => part.functionCall !== undefined);
    if (first) first.thoughtSignature ??= FOREIGN_CALL;
  }

  return request;
}

/** The efforts a model takes, among those a client may choose. */
export const effortsOf = (model: Model<Api>): ThinkingEffort[] =>
  ThinkingEffort.options.filter((effort) => getSupportedThinkingLevels(model).includes(effort));

/** A provider as sessions use it, whoever's models it has. One that can't think at all is left out: they are old. */
function prepared(provider: Provider): Provider {
  const models = provider
    .getModels()
    .filter((model) => effortsOf(model).length > 0)
    .map(asRun);

  return {
    ...provider,
    getModels: () => models,
    streamSimple: (model, context, options) =>
      provider.streamSimple(
        model,
        context,
        model.api === 'google-generative-ai'
          ? {
              ...options,
              onPayload: async (payload, asked) =>
                signForeignCalls((await options?.onPayload?.(payload, asked)) ?? payload),
            }
          : options,
      ),
  };
}

type Named = { provider: string };

const renamed = <T extends Named>(one: T, names: Readonly<Record<string, string>>): T => ({
  ...one,
  provider: names[one.provider] ?? one.provider,
});

// pi-ai knows a sign-in with ChatGPT only at its provider for OpenAI, whose API key is another payer here. Each accepts
// only the reasoning that it encrypted itself, so in a chat that moves between them the other's is a stranger's.
const TO_OPENAI = { chatgpt: 'openai', openai: 'openai-api-key' };
const FROM_OPENAI = { openai: 'chatgpt' };

/** OpenAI's models, paid for by the ChatGPT plan that the person signed in with. */
function onChatGpt(provider: Provider): Provider {
  // OpenAI takes no change of effort in the middle of a chat then, as pi-ai knows when it sends the request.
  const models = provider.getModels().map((model) => ({
    ...renamed(model, FROM_OPENAI),
    compat: { ...model.compat, supportsMidConvoEffort: false },
  }));

  const answer = (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type === 'done') return { ...event, message: renamed(event.message, FROM_OPENAI) };
    if (event.type === 'error') return { ...event, error: renamed(event.error, FROM_OPENAI) };

    return { ...event, partial: renamed(event.partial, FROM_OPENAI) };
  };

  return {
    ...provider,
    id: 'chatgpt',
    name: 'ChatGPT',
    auth: { oauth: provider.auth.oauth },
    getModels: () => models,
    streamSimple(model, context, options) {
      const messages = context.messages.map((message) =>
        message.role === 'assistant' ? renamed(message, TO_OPENAI) : message,
      );
      const answers = provider.streamSimple(renamed(model, TO_OPENAI), { ...context, messages }, options);
      const output = createAssistantMessageEventStream();

      // It never throws: a failure is its last event.
      void (async () => {
        for await (const event of answers) output.push(answer(event));
        output.end();
      })();

      return output;
    },
  };
}

/** Google without its research agents, which answer only at another API of its (https://ai.google.dev/gemini-api/docs/deep-research). */
function onGoogle(provider: Provider): Provider {
  const models = provider.getModels().filter(({ id }) => !id.startsWith('deep-research-'));

  return { ...provider, getModels: () => models };
}

/** OpenCode Console, whose free models refuse every program but OpenCode itself. pi-ai still has its older name. */
function onConsole(provider: Provider): Provider {
  const models = provider.getModels().filter(({ cost }) => cost.input + cost.output > 0);

  return { ...provider, name: 'OpenCode Console', getModels: () => models };
}

/** The providers as sessions run them, each with every model that the server can run there. */
export const PROVIDERS: Record<ModelProvider, Provider> = {
  anthropic: prepared(anthropicProvider()),
  google: onGoogle(prepared(googleProvider())),
  openai: prepared(openaiProvider()),
  chatgpt: onChatGpt(prepared(openaiProvider())),
  opencode: onConsole(prepared(opencodeProvider())),
  'opencode-go': prepared(opencodeGoProvider()),
};

type ModelName = Pick<ModelChoice, 'provider' | 'id'>;

/**
 * A model that the server can run. pi-ai's catalog says so, and not the provider's own list (model-lists.ts), so that a
 * chat never waits for one. A model that the account doesn't have is refused by its provider.
 */
const modelOf = ({ provider, id }: ModelName): Model<Api> | undefined =>
  PROVIDERS[provider].getModels().find((model) => model.id === id);

/** How many tokens a session may fill, or null for a model that the catalog no longer has. */
export const contextLimit = (model: ModelName): number | null => modelOf(model)?.contextWindow ?? null;

/** Why a session can't run at a choice, or undefined when it can. One that names no effort fits any model. */
export function refusedChoice(choice: ModelChoice): ApiErrorCode | undefined {
  const model = modelOf(choice);

  if (!model) return 'unknown_model';

  return choice.effort === undefined || effortsOf(model).includes(choice.effort) ? undefined : 'invalid_request';
}

/** The effort a session keeps when it moves to a model: the same one, or the nearest the model takes. */
export function nearestEffort(choice: ModelName, effort: ThinkingEffort): ThinkingEffort {
  const model = modelOf(choice);

  if (!model) throw new Error(`There is no ${choice.provider} model ${choice.id}`);

  return ThinkingEffort.parse(clampThinkingLevel(model, effort));
}

/** The model that the setting names, or undefined for none. Of the providers that have it the first is meant. */
export function configuredModel(id: string): ModelName | undefined {
  const provider = ModelProvider.options.find((one) => modelOf({ provider: one, id }));

  return provider && { provider, id };
}
