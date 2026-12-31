import { z } from 'zod';

// Who a chat's model is paid through: a lab's own API key, a key of OpenCode Console or of its plan Go, or a ChatGPT plan.
// One model can be listed by several, and only the person moves a chat from one to another.
export const ModelProvider = z.enum(['anthropic', 'google', 'openai', 'chatgpt', 'opencode', 'opencode-go']);

export type ModelProvider = z.infer<typeof ModelProvider>;

const CLAUDE = ['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-haiku-5-5'] as const;
const GEMINI = ['gemini-4-carbon', 'gemini-helium', 'gemini-4-neon'] as const;
const GPT = ['gpt-6.3-astra', 'gpt-6.2-sol'] as const;

// The models a session may use, in the picker's order. A newer server may offer more. The app moves a saved choice that
// is gone from here to its provider's first model.
export const MODEL_IDS = {
  anthropic: CLAUDE,
  google: GEMINI,
  openai: GPT,
  chatgpt: GPT,
  opencode: [...CLAUDE, ...GEMINI, ...GPT],
  // The only one of the models above that the plan has.
  'opencode-go': ['claude-haiku-5-5'],
} as const satisfies Record<ModelProvider, readonly string[]>;

/**
 * How hard the model thinks, in pi-ai's names (`xhigh` is "Extra high"). A model takes some of these, which GET /v1/models
 * lists; every model takes `low` to `high`. Several can't turn thinking off, so there is no `off`.
 */
export const ThinkingEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export type ThinkingEffort = z.infer<typeof ThinkingEffort>;

// What a session runs with when its creation leaves the effort out.
export const DEFAULT_EFFORT: ThinkingEffort = 'high';

const effort = ThinkingEffort.optional();

// A model choice as a client sends it: at creation, or later to change the model or effort between messages. The server
// refuses an effort the model doesn't take.
export const ModelChoice = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('anthropic'), id: z.enum(MODEL_IDS.anthropic), effort }),
  z.strictObject({ provider: z.literal('google'), id: z.enum(MODEL_IDS.google), effort }),
  z.strictObject({ provider: z.literal('openai'), id: z.enum(MODEL_IDS.openai), effort }),
  z.strictObject({ provider: z.literal('chatgpt'), id: z.enum(MODEL_IDS.chatgpt), effort }),
  z.strictObject({ provider: z.literal('opencode'), id: z.enum(MODEL_IDS.opencode), effort }),
  z.strictObject({ provider: z.literal('opencode-go'), id: z.enum(MODEL_IDS['opencode-go']), effort }),
]);

export type ModelChoice = z.infer<typeof ModelChoice>;

const AvailableModel = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  // What a session may fill before it is compacted, which can be less than the provider's own limit.
  contextWindow: z.int().positive(),
  efforts: z.array(ThinkingEffort).min(1),
});

// GET /v1/models: every provider in the picker's order. `configured` is whether its key is set, or the person is
// signed in there, so a model of a provider without one can be shown but not run.
export const ListModelsResponse = z.strictObject({
  providers: z.array(
    z.strictObject({ provider: ModelProvider, configured: z.boolean(), models: z.array(AvailableModel).min(1) }),
  ),
});
