import assert from 'node:assert/strict';

import { ModelProvider } from '@cloud-swe/protocol';
import type { OAuthCredential } from '@earendil-works/pi-ai';
import { z } from 'zod';

import type { Credentials } from '../../src/account/credentials.ts';
import { PROVIDERS } from '../../src/account/models.ts';
import type { RunModel } from '../../src/harness/store.ts';
import type { Asked } from './providers.ts';

/**
 * Whose API a model speaks, whoever made it and whoever is paid for it: what a request looks like, and how its cache
 * works. `chat` is OpenAI's older one, Chat Completions, which most open models speak.
 */
export type Lab = 'anthropic' | 'google' | 'openai' | 'chat';

type Payer = { model: RunModel; other: string; keepsMs: number; setting?: keyof typeof FAKE_KEYS };

/**
 * For each provider, the model its tests run at, another one of its own, how long it keeps a prompt at least, and the
 * setting that holds its key, if it takes one.
 */
export const PAYERS: Record<ModelProvider, Payer> = {
  anthropic: {
    model: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
    other: 'claude-haiku-5-5',
    keepsMs: 5 * 60_000,
    setting: 'ANTHROPIC_API_KEY',
  },
  google: {
    model: { provider: 'google', id: 'gemini-4-neon', effort: 'high' },
    other: 'gemini-helium',
    keepsMs: 5 * 60_000,
    setting: 'GEMINI_API_KEY',
  },
  openai: {
    model: { provider: 'openai', id: 'gpt-6.3-astra', effort: 'high' },
    other: 'gpt-6.2-sol',
    keepsMs: 30 * 60_000,
    setting: 'OPENAI_API_KEY',
  },
  chatgpt: {
    model: { provider: 'chatgpt', id: 'gpt-6.3-astra', effort: 'high' },
    other: 'gpt-6.2-sol',
    keepsMs: 30 * 60_000,
  },
  opencode: {
    model: { provider: 'opencode', id: 'gpt-6.3-astra', effort: 'high' },
    other: 'claude-haiku-5-5',
    keepsMs: 30 * 60_000,
    setting: 'OPENCODE_API_KEY',
  },
  'opencode-go': {
    model: { provider: 'opencode-go', id: 'deepseek-v4.1-flash', effort: 'high' },
    other: 'claude-haiku-5-5',
    keepsMs: 5 * 60_000,
    setting: 'OPENCODE_API_KEY',
  },
};

/** Whether a model takes another effort in the middle of a chat, as pi-ai's catalog says. */
export function takesEffort({ provider, id }: Pick<RunModel, 'provider' | 'id'>): boolean {
  const compat = PROVIDERS[provider].getModels().find((model) => model.id === id)?.compat;

  return compat !== undefined && 'supportsMidConvoEffort' in compat && compat.supportsMidConvoEffort === true;
}

/** A key for each provider that takes one, as the server's settings have it. */
export const FAKE_KEYS = {
  ANTHROPIC_API_KEY: 'fake-key',
  GEMINI_API_KEY: 'fake-key',
  // One that isn't like this counts as a sign-in with ChatGPT.
  OPENAI_API_KEY: 'sk-fake-key',
  OPENCODE_API_KEY: 'fake-key',
};

/** A sign-in with ChatGPT that needs no renewal. */
export const TOKENS: OAuthCredential = {
  type: 'oauth',
  access: 'chatgpt-access-token',
  refresh: 'chatgpt-refresh-token',
  expires: Date.now() + 10 * 86_400_000,
  clientId: 'issued-client-id',
  scopes: ['chatgpt.tokens.use.direct'],
};

/** An account that can pay these providers, with a made-up key or the one given. */
export const paying = (
  providers: readonly ModelProvider[] = ModelProvider.options,
  key?: string,
): Pick<Credentials, 'modelCredential' | 'renew'> => ({
  modelCredential(provider) {
    if (!providers.includes(provider)) return undefined;
    if (provider === 'chatgpt') return TOKENS;

    return { type: 'api_key', key: key ?? (provider === 'openai' ? 'sk-fake-key' : 'fake-key') };
  },
  renew: () => Promise.reject(new Error('Nothing has to be renewed')),
});

const Block = z.looseObject({ cache_control: z.unknown().optional() });

const Anthropic = z.looseObject({
  tools: z.array(Block).default([]),
  system: z.array(Block).default([]),
  messages: z.array(z.looseObject({ content: z.union([z.string(), z.array(Block)]) })),
});

const Google = z.looseObject({
  generationConfig: z.looseObject({ maxOutputTokens: z.unknown().optional() }).default({}),
  contents: z.array(z.unknown()),
});

const OpenAi = z.looseObject({ input: z.array(z.unknown()) });
const Chat = z.looseObject({ messages: z.array(z.unknown()) });

/** A block without the mark of where the cache ends, which moves on with the chat and is no part of what is cached. */
const unmarked = ({ cache_control: _mark, ...block }: z.infer<typeof Block>) => block;

const PIECES: Record<Lab, (body: unknown) => unknown[]> = {
  anthropic(body) {
    const { tools, system, messages, max_tokens: _most, ...settings } = Anthropic.parse(body);
    // Anthropic keeps what comes before the last mark. Behind it is only the effort of the answer that is asked for.
    const end = messages.findLastIndex(
      ({ content }) => typeof content !== 'string' && content.some((block) => 'cache_control' in block),
    );

    return [
      settings,
      ...tools.map(unmarked),
      ...system.map(unmarked),
      ...messages.slice(0, end + 1).map(({ content, ...message }) => ({
        ...message,
        content: typeof content === 'string' ? [{ type: 'text', text: content }] : content.map(unmarked),
      })),
    ];
  },
  // How hard it thinks comes before all else (https://ai.google.dev/gemini-api/docs/caching).
  google(body) {
    const { generationConfig, contents, ...settings } = Google.parse(body);
    const { maxOutputTokens: _most, ...thinking } = generationConfig;

    return [thinking, settings, ...contents];
  },
  openai(body) {
    const { input, max_output_tokens: _most, ...settings } = OpenAi.parse(body);
    const last = input.at(-1);
    // The effort of the answer that is asked for. It stays there once the answer has come.
    const isEffort = z.looseObject({ type: z.literal('configuration_update') }).safeParse(last).success;

    return [settings, ...(isEffort ? input.slice(0, -1) : input)];
  },
  chat(body) {
    const { messages, max_tokens: _most, max_completion_tokens: _mostToo, ...settings } = Chat.parse(body);

    return [settings, ...messages];
  },
};

type ModelRequest = Pick<Asked, 'provider' | 'lab' | 'model' | 'body'>;

/**
 * What a provider can keep of a request, from its first byte on: the model, whose cache is its own, the settings, the
 * tools, the prompt, each message.
 */
export const cacheable = ({ provider, lab, model, body }: ModelRequest): string[] =>
  [`${provider} ${model}`, ...PIECES[lab](JSON.parse(body))].map((piece) => JSON.stringify(piece));

/** Where a request stops being the one before it, or undefined when it begins with all of it. */
export function breaksAt(before: ModelRequest, after: ModelRequest): string | undefined {
  if (after.lab === 'anthropic')
    assert.match(
      JSON.stringify(Anthropic.parse(JSON.parse(after.body)).messages),
      /"cache_control"/,
      'nothing in the conversation is marked for the cache',
    );

  const [had, has] = [cacheable(before), cacheable(after)];
  const at = had.findIndex((piece, index) => piece !== has[index]);

  if (at < 0) return undefined;
  const [was = '', is = 'nothing'] = [had[at], has[at]];
  const from = Math.max(0, [...was].findIndex((char, index) => char !== is[index]) - 80);

  return `piece ${at} of ${had.length}\n  was: …${was.slice(from, from + 400)}\n  is:  …${is.slice(from, from + 400)}`;
}
