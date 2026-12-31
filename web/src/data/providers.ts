import type { ModelProvider } from '@cloud-swe/protocol';

import type { Brand } from '../ui/mark.tsx';

type About = { name: string; brand: Brand; detail: string };

export const PROVIDERS = {
  chatgpt: { name: 'ChatGPT', brand: 'openai', detail: 'GPT models on your ChatGPT plan, no key' },
  'opencode-go': { name: 'OpenCode Go', brand: 'opencode', detail: 'Open models on a monthly plan' },
  anthropic: { name: 'Anthropic', brand: 'claude', detail: 'Claude Opus, Sonnet and Haiku' },
  openai: { name: 'OpenAI', brand: 'openai', detail: 'GPT models, paid by use' },
  google: { name: 'Google', brand: 'gemini', detail: 'Gemini models' },
  opencode: { name: 'OpenCode Console', brand: 'opencode', detail: 'Models from many makers, prepaid' },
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
