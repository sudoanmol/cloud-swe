/**
 * Path: server/test/subagent-model.ts
 * Used by: server/test/{anthropic-live.test,subagent-control.test,subagent-messages.test,subagent-worktrees.test,subagents.test}.ts.
 * Purpose: Reads a captured model request well enough to script an orchestrator and its workers from one model (who is asking and what the last message says), and reads a lifecycle rig's threads, messages and reports.
 */

import type { Entry } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, model, waitFor } from './rig.ts';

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

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

/** Answers every model request with `route`'s tool calls or text, and keeps every parsed request. */
export function script(rig: Rig, route: (request: ModelRequest) => Call[] | string | Promise<Call[] | string>) {
  const seen: ModelRequest[] = [];

  rig.setAnswer(async (body) => {
    const request = modelRequest(body);
    seen.push(request);
    const answer = await route(request);

    return Array.isArray(answer)
      ? modelAnswer(model.id, answer, { text: 'Working on it' })
      : modelAnswer(model.id, [], { text: answer });
  });

  return seen;
}

const messages = (entries: readonly Entry[]) =>
  entries.flatMap((entry) =>
    entry.kind === 'message' && entry.role === 'user'
      ? [{ text: entry.content.map((part) => (part.kind === 'text' ? part.text : '')).join(''), from: entry.from }]
      : [],
  );

/** The user-role messages of a thread's active conversation, with who sent each. */
export async function userMessages(rig: Rig, sessionId: string, threadId: string) {
  const thread = await rig.thread(sessionId, threadId);

  return messages((await rig.history(sessionId, thread.activeConversationId)).entries);
}

export const subagentOf = async (rig: Rig, sessionId: string, name: string) =>
  waitFor(async () => (await rig.session(sessionId)).threads.find((thread) => thread.name === name));

/** The reports a thread (the primary unless named) has received. */
export const reports = async (rig: Rig, sessionId: string, threadId = sessionId) =>
  (await userMessages(rig, sessionId, threadId)).filter(({ from }) => from?.kind === 'report');

export const resultsOf = (request: ModelRequest | undefined) => (request ? toolResults(request.body) : []);
