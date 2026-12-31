import type { ModelProvider } from '@cloud-swe/protocol';

import type { Brand } from '../ui/mark.tsx';

type About = { name: string; brand: Brand };

export const PROVIDERS = {
  chatgpt: { name: 'ChatGPT', brand: 'openai' },
  'opencode-go': { name: 'OpenCode Go', brand: 'opencode' },
  anthropic: { name: 'Anthropic', brand: 'claude' },
  openai: { name: 'OpenAI', brand: 'openai' },
  google: { name: 'Google', brand: 'gemini' },
  opencode: { name: 'OpenCode Console', brand: 'opencode' },
} satisfies Record<ModelProvider, About>;

/** Whose model it is, by its ID, for one that OpenCode sells. */
const MAKERS: readonly (readonly [string, Brand])[] = [
  ['claude', 'claude'],
  ['gpt', 'openai'],
  ['gemini', 'gemini'],
  ['kimi', 'kimi'],
  ['glm', 'zai'],
  ['deepseek', 'deepseek'],
];

export const brandOf = (provider: ModelProvider, model: string): Brand =>
  MAKERS.find(([start]) => model.startsWith(start))?.[1] ?? PROVIDERS[provider].brand;
