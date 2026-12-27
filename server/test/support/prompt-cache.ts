import assert from 'node:assert/strict';

import type { ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

const Block = z.looseObject({ cache_control: z.unknown().optional() });

const Anthropic = z.looseObject({
  tools: z.array(Block).default([]),
  system: z.array(Block),
  messages: z.array(z.looseObject({ content: z.union([z.string(), z.array(Block)]) })),
});

const Google = z.looseObject({
  systemInstruction: z.unknown().optional(),
  tools: z.unknown().optional(),
  toolConfig: z.unknown().optional(),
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
    assert.ok(end >= 0, 'nothing in the conversation is marked for the cache');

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
  // How long and how hard it thinks is in its settings, which are no part of the prompt.
  google(body) {
    const { systemInstruction, tools, toolConfig, contents } = Google.parse(body);

    return [{ systemInstruction, tools, toolConfig }, ...contents];
  },
  openai(body) {
    const { input, max_output_tokens: _most, ...settings } = OpenAi.parse(body);
    const last = input.at(-1);
    // The effort of the answer that is asked for. It stays there once the answer has come.
    const isEffort = z.looseObject({ type: z.literal('configuration_update') }).safeParse(last).success;

    return [settings, ...(isEffort ? input.slice(0, -1) : input)];
  },
};

/** What a provider can keep of a request, from its first byte on: the settings, the tools, the prompt, each message. */
export const cacheable = (provider: ModelProvider, body: string): string[] =>
  PIECES[provider](JSON.parse(body)).map((piece) => JSON.stringify(piece));

/** Where a request stops being the one before it, or undefined when it begins with all of it. */
export function breaksAt(provider: ModelProvider, before: string, after: string): string | undefined {
  const [had, has] = [cacheable(provider, before), cacheable(provider, after)];
  const at = had.findIndex((piece, index) => piece !== has[index]);

  if (at < 0) return undefined;
  const [was = '', is = 'nothing'] = [had[at], has[at]];
  const from = Math.max(0, [...was].findIndex((char, index) => char !== is[index]) - 80);

  return `piece ${at} of ${had.length}\n  was: …${was.slice(from, from + 400)}\n  is:  …${is.slice(from, from + 400)}`;
}
