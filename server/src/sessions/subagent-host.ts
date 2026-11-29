/**
 * Path: server/src/sessions/subagent-host.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: What the subagent tool reaches in the session: the one admission path for agent messages, Pi's settlement of a message, notices and thread reads.
 */

import type { OperationReceipt, SubmitMessageRequest } from '@cloud-swe/protocol';

import type { Result } from '../errors.ts';
import type { ToolHost } from '../sandbox/host.ts';
import type { SubagentHost } from '../tools/subagent-tasks.ts';
import type { MessageOrigin } from './messages.ts';
import { writeNotice } from './notice.ts';
import { openConversation } from './pi.ts';
import { threadProjection } from './projection.ts';

type Admit = (
  conversationId: string,
  request: SubmitMessageRequest,
  origin: MessageOrigin,
) => Promise<Result<OperationReceipt>>;

/** `admit` is the Session DO's own admission, so an agent's message passes every check a client's does. */
export function subagentHost(host: ToolHost, admit: Admit): SubagentHost {
  return {
    storage: host.storage,
    admit: (conversationId, request, from) => admit(conversationId, request, { source: 'agent', from }),
    async settled(conversationId, operationId, context) {
      const conversation = await openConversation(host.harness, conversationId);

      if (!conversation) return undefined;
      const record = await (await host.harness.storage()).submissionByRequest(conversation.id, operationId, context);
      const submission = record && (await (await host.harness.pi()).submission(record.id, context));

      return submission?.wait(context);
    },
    notice: (conversationId, key, text) => writeNotice(host.harness, conversationId, key, text),
    thread: (threadId) => threadProjection(host, threadId),
  };
}
