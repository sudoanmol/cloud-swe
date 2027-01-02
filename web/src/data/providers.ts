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

/** A chat can have one that this app doesn't know any more. */
const aboutOf = (provider: string): About | undefined =>
  Object.entries(PROVIDERS).find(([known]) => known === provider)?.[1];

export const providerName = (provider: string) => aboutOf(provider)?.name ?? provider;

export const brandOf = (provider: string, model: string): Brand | undefined =>
  MAKERS.find(([start]) => model.startsWith(start))?.[1] ?? aboutOf(provider)?.brand;
