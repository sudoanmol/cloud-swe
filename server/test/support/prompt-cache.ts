import assert from 'node:assert/strict';

import type { ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { RunModel } from '../../src/harness/store.ts';
import type { Asked } from './providers.ts';

type Lab = { model: RunModel; other: string; keepsMs: number; setting: string; key: string };

/**
 * For each lab, the model its tests run at, another one of its own, how long it keeps a prompt at least, and a key as the
 * server's settings have it.
 */
export const LABS = {
  anthropic: {
    model: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
    other: 'claude-haiku-5-5',
    keepsMs: 5 * 60_000,
    setting: 'ANTHROPIC_API_KEY',
    key: 'fake-key',
  },
  google: {
    model: { provider: 'google', id: 'gemini-4-neon', effort: 'high' },
    other: 'gemini-helium',
    keepsMs: 5 * 60_000,
    setting: 'GEMINI_API_KEY',
    key: 'fake-key',
  },
  openai: {
    model: { provider: 'openai', id: 'gpt-6.3-astra', effort: 'high' },
    other: 'gpt-6.2-sol',
    keepsMs: 30 * 60_000,
    setting: 'OPENAI_API_KEY',
    // One that isn't like this counts as a ChatGPT sign-in, which can't change the effort in the middle.
    key: 'sk-fake-key',
  },
} satisfies Record<ModelProvider, Lab>;

export const FAKE_KEYS = Object.fromEntries(Object.values(LABS).map(({ setting, key }) => [setting, key]));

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

/** A block without the mark of where the cache ends, which moves on with the chat and is no part of what is cached. */
const unmarked = ({ cache_control: _mark, ...block }: z.infer<typeof Block>) => block;

const PIECES: Record<ModelProvider, (body: unknown) => unknown[]> = {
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
};

type ModelRequest = Pick<Asked, 'provider' | 'model' | 'body'>;

/**
 * What a provider can keep of a request, from its first byte on: the model, whose cache is its own, the settings, the
 * tools, the prompt, each message.
 */
export const cacheable = ({ provider, model, body }: ModelRequest): string[] =>
  [model, ...PIECES[provider](JSON.parse(body))].map((piece) => JSON.stringify(piece));

/** Where a request stops being the one before it, or undefined when it begins with all of it. */
export function breaksAt(before: ModelRequest, after: ModelRequest): string | undefined {
  if (after.provider === 'anthropic')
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
