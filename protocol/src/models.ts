import { z } from 'zod';

// Who a chat's model is paid through: a lab's own API key, a key of OpenCode Console or of its plan Go, or a ChatGPT plan.
// One model can be listed by several, and only the person moves a chat from one to another.
export const ModelProvider = z.enum(['anthropic', 'google', 'openai', 'chatgpt', 'opencode', 'opencode-go']);

export type ModelProvider = z.infer<typeof ModelProvider>;

/**
 * How hard the model thinks, in pi-ai's names (`xhigh` is "Extra high"). A model takes some of these, at least one, which
 * GET /v1/models lists. Several can't turn thinking off, so there is no `off`.
 */
export const ThinkingEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export type ThinkingEffort = z.infer<typeof ThinkingEffort>;

// What a session runs with when its creation leaves the effort out, or the nearest that its model takes.
export const DEFAULT_EFFORT: ThinkingEffort = 'high';

// A model choice as a client sends it: at creation, or later to change the model or effort between messages. The ID is one
// that GET /v1/models lists for the provider. The server refuses a model it can't run, and an effort the model doesn't take.
export const ModelChoice = z.strictObject({
  provider: ModelProvider,
  id: z.string().min(1).max(256),
  effort: ThinkingEffort.optional(),
});

export type ModelChoice = z.infer<typeof ModelChoice>;

const AvailableModel = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  // What a session may fill before it is compacted, which can be less than the provider's own limit.
  contextWindow: z.int().positive(),
  efforts: z.array(ThinkingEffort).min(1),
});

// GET /v1/models: every provider in the picker's order. `configured` is whether its key is set, or the person is signed in
// there. Its models are the current ones of those that the provider itself lists for that account and the server can run, the newest first as
// far as the provider says. One that isn't configured has none.
export const ListModelsResponse = z.strictObject({
  providers: z.array(
    z.strictObject({ provider: ModelProvider, configured: z.boolean(), models: z.array(AvailableModel) }),
  ),
});
