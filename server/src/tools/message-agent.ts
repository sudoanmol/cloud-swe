/**
 * Path: server/src/tools/message-agent.ts
 * Used by: server/src/tools/registry.ts.
 * Purpose: A worker's `message_agent` tool: a message to its parent or a sibling, delivered once by a reporter task, with the answer reported back only when the worker expects one.
 */

import { SubmitMessageRequest } from '@cloud-swe/protocol';
import { type Static, StringEnum, Type } from '@earendil-works/pi-ai';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';

import { toolDescriptions } from '../prompts/index.ts';
import { requireSession, threadById, threadOfConversation } from '../thread-store.ts';
import { text } from '../tool-result.ts';
import { holdSlot, oneAtATime, type reporterTask, type SubagentHost } from './subagent-tasks.ts';
import { MAX_RUNNING_SUBAGENTS, working, workingCount } from './subagents.ts';

const parameters = Type.Object({
  to: Type.String({ description: 'parent, or a sibling worker’s name' }),
  message: Type.String({ description: 'the message' }),
  mode: Type.Optional(
    StringEnum(['steer', 'followUp'], { description: 'steer (default) reaches a busy agent at its next step' }),
  ),
  expectReply: Type.Optional(
    Type.Boolean({ description: 'true: the answer comes back to you as a message. Default false' }),
  ),
});

type Args = Static<typeof parameters>;

/**
 * Deferred and model-only: no conversation is offered it but a worker's, which loads it when spawned, so the primary and
 * its scripts never see it.
 */
export function messageAgentTool(host: SubagentHost, Reporter: ReturnType<typeof reporterTask>): ToolRegistration {
  return defineTool({
    name: 'message_agent',
    description: toolDescriptions.messageAgent,
    parameters,
    callers: ['model'],
    deferred: true,
    // Not rerun after a crash, like the subagent tool: the model sees the interrupted call.
    replay: 'unsafe',
    async execute(args: Args, api, context) {
      const session = await requireSession(host.storage);
      const sender = threadOfConversation(session, String(api.conversationId));

      if (sender.kind !== 'subagent' || sender.parentThreadId === null)
        return text('Only a subagent can message other agents.', true);
      const { parentThreadId } = sender;

      const target =
        args.to === 'parent'
          ? threadById(session, parentThreadId)
          : session.threads.find(
              (thread) =>
                thread.parentThreadId === parentThreadId && thread.id !== sender.id && thread.name === args.to,
            );

      if (!target) return text(`No agent is ${args.to}: use parent or a sibling’s name.`, true);
      const message = SubmitMessageRequest.shape.text.safeParse(args.message);

      if (!message.success) return text('message_agent needs a message of at most 64000 characters.', true);

      const mode = args.mode === 'followUp' ? 'followUp' : 'steer';

      // The cap check and what it lets start, one at a time with the orchestrator's spawns and sends.
      return oneAtATime(host.storage, async () => {
        // A message that would start an idle worker counts toward the cap.
        const shown = await host.thread(target.id);

        if (
          target.kind === 'subagent' &&
          shown &&
          !working(host.storage, shown) &&
          (await workingCount(host, session)) >= MAX_RUNNING_SUBAGENTS
        )
          return text(`${MAX_RUNNING_SUBAGENTS} subagents are already working; ${args.to} can’t start now.`, true);

        // Without expectReply nothing waits for an answer, so two workers can't keep each other busy.
        const input = {
          from: sender.id,
          to: target.id,
          message: message.data,
          mode,
          kind: 'message',
          quiet: !args.expectReply,
          slot: holdSlot(host.storage, target.id),
        } as const;

        await api.commit(
          (tx) => tx.createTask(Reporter, input, { ownership: { kind: 'conversation' }, background: true }),
          context,
        );

        return text(args.expectReply ? `Sent to ${args.to}; the answer arrives as a message.` : `Sent to ${args.to}.`);
      });
    },
  });
}
