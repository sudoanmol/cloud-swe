/**
 * Path: protocol/src/models.ts
 * Used by: protocol/src/index.ts.
 * Purpose: The models and thinking efforts a session may run with, and the choice a client sends to pick them.
 */

import { z } from 'zod';

// The Anthropic models a session may use, in the picker's order. A newer server may offer more.
export const MODEL_IDS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] as const;

export const ModelId = z.enum(MODEL_IDS);

/**
 * How hard the model thinks, as Pi names Anthropic's `output_config.effort` (`xhigh` is "Extra high"). These five are
 * what all three models accept; thinking can't be turned off on Opus 5.5 or Sonnet 5.5, so there is no `off`.
 */
export const ThinkingEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export type ThinkingEffort = z.infer<typeof ThinkingEffort>;

// What a session runs with when its creation leaves the effort out.
export const DEFAULT_EFFORT: ThinkingEffort = 'high';

// A model choice as a client sends it: at creation, or later to change the model or effort between messages.
export const ModelChoice = z.strictObject({
  provider: z.literal('anthropic'),
  id: ModelId,
  effort: ThinkingEffort.optional(),
});

export type ModelChoice = z.infer<typeof ModelChoice>;
