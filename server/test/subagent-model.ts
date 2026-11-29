/**
 * Path: server/test/subagent-model.ts
 * Used by: server/test/{subagent-worktrees.test,subagents.test}.ts.
 * Purpose: Reads a captured model request well enough to script an orchestrator and its workers from one model: who is asking and what the last message says.
 */

import { z } from 'zod';

import type { Call } from './rig.ts';

const Part = z.object({ text: z.string() });

// A message's text, tool results' text included; other blocks read as empty.
const Block = z.union([
  z.object({ type: z.literal('text'), text: z.string() }).transform(({ text }) => text),
  z
    .object({ type: z.literal('tool_result'), content: z.union([z.string(), z.array(Part)]).optional() })
    .transform(({ content = '' }) => (Array.isArray(content) ? content.map(({ text }) => text).join('') : content)),
  z.object({ type: z.string() }).transform(() => ''),
]);

const Content = z.union([z.string().transform((text) => [text]), z.array(Block)]);

const Request = z.looseObject({
  messages: z.array(z.looseObject({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.looseObject({ name: z.string() })).optional(),
});

/**
 * `orchestrator` is whether the asking conversation has the subagent tool; `last` is the newest message's text, tool
 * results included; `afterTools` is whether that message holds tool results.
 */
export function modelRequest(body: string) {
  const request = Request.parse(JSON.parse(body));
  // Prompt changes come as a system message after the newest one.
  const last = request.messages.findLast(({ role }) => role !== 'system');
  const texts = Content.parse(last?.content ?? []);

  return {
    orchestrator: request.tools?.some(({ name }) => name === 'subagent') ?? false,
    tools: request.tools?.map(({ name }) => name) ?? [],
    last: texts.join('\n'),
    afterTools: z
      .array(z.object({ type: z.string() }))
      .catch([])
      .parse(last?.content)
      .some(({ type }) => type === 'tool_result'),
    body,
  };
}

export type ModelRequest = ReturnType<typeof modelRequest>;

export const toolCall = (name: string, args: Call['arguments']): Call => ({
  id: crypto.randomUUID(),
  name,
  arguments: args,
});

export const subagentCall = (args: Call['arguments']) => toolCall('subagent', args);
