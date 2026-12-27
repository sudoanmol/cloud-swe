import { z } from 'zod';

import { BackgroundCommand } from './background.ts';
import { SecretRequest } from './environments.ts';
import { Question } from './interaction.ts';
import { SessionId } from './primitives.ts';

// The other session, and its title when it sent the message. Null when it had none yet.
const session = { sessionId: SessionId, title: z.string().min(1).nullable() };

/**
 * Who a message to the agent is from, with what it is about as that was then, so a client never reads it out of the
 * text. Everything but `person` reaches the agent without the person sending a message.
 */
export const MessageFrom = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person') }),
  // The person's answer to a question of the agent's, or their refusal to answer.
  z.strictObject({ kind: z.literal('question'), question: Question }),
  // What the person decided on a request for a network secret.
  z.strictObject({ kind: z.literal('secret_request'), request: SecretRequest }),
  // The agent that made this session gives it its task. The text is the task.
  z.strictObject({ kind: z.literal('task'), ...session }),
  // The agent of another session writes to this one.
  z.strictObject({ kind: z.literal('message'), ...session }),
  // A subagent of this session is done. The text is the start of its last message, and can be empty. `reason` says why
  // it failed.
  z.strictObject({
    kind: z.literal('report'),
    ...session,
    state: z.enum(['completed', 'failed', 'cancelled']),
    reason: z.string().min(1).optional(),
  }),
  // A background command has ended, or still runs after a while. The text is the end of its output, and can be empty.
  z.strictObject({ kind: z.literal('command'), command: BackgroundCommand }),
]);

export type MessageFrom = z.infer<typeof MessageFrom>;
