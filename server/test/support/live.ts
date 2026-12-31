import type { ModelProvider } from '@cloud-swe/protocol';

import { PAYERS } from './prompt-cache.ts';

const { ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, OPENCODE_API_KEY, OPENCODE, OPENCODE_GO } = process.env;

/** For each provider, the cheapest model that a chat can run on. */
export const CHEAPEST: Record<ModelProvider, string> = {
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-helium',
  openai: 'gpt-6.2-sol',
  chatgpt: 'gpt-6.2-sol',
  opencode: 'gpt-6.2-sol',
  'opencode-go': 'deepseek-v4.1-flash',
};

/**
 * The real key of each provider that takes one. `bun run test` passes it on only when the provider's flag is on, and says
 * which of the two at OpenCode is meant, whose key is the same. ChatGPT has none: only a person signs in to it.
 */
export const LIVE = [
  { provider: 'anthropic', key: ANTHROPIC_API_KEY, host: 'api.anthropic.com' },
  { provider: 'google', key: GEMINI_API_KEY, host: 'generativelanguage.googleapis.com' },
  { provider: 'openai', key: OPENAI_API_KEY, host: 'api.openai.com' },
  { provider: 'opencode', key: OPENCODE && OPENCODE_API_KEY, host: 'opencode.ai' },
  { provider: 'opencode-go', key: OPENCODE_GO && OPENCODE_API_KEY, host: 'opencode.ai' },
] as const satisfies { provider: ModelProvider; key: string | undefined; host: string }[];

/** The server's setting with a provider's key. */
export const keyOf = (provider: (typeof LIVE)[number]['provider'], key = ''): Record<string, string> => {
  const { setting } = PAYERS[provider];

  return setting ? { [setting]: key } : {};
};
