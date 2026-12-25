import type { AssistantMessage, Context, Message, ToolCall } from '@earendil-works/pi-ai';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';

import { modelMessages } from './context.ts';
import { type Entry, isRepeatable, toolCalls } from './entries.ts';

// How much of a tool's result the summarizer reads.
const RESULT_CHARS = 2000;

const SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const textOf = (content: Message['content']) =>
  typeof content === 'string'
    ? content
    : content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, most)}\n\n[... ${text.length - most} more characters truncated]`;

const callText = ({ name, arguments: args }: ToolCall) =>
  `${name}(${Object.entries(args)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(', ')})`;

function spoken(message: Message): string[] {
  const text = textOf(message.content);

  switch (message.role) {
    case 'user':
      return text ? [`[User]: ${text}`] : [];
    case 'toolResult':
      return text ? [`[Tool result]: ${cut(text, RESULT_CHARS)}`] : [];
    case 'assistant': {
      const calls = toolCalls(message).map(callText).join('; ');

      return [...(text ? [`[Assistant]: ${text}`] : []), ...(calls ? [`[Assistant tool calls]: ${calls}`] : [])];
    }
    case 'system':
      return [];
  }
}

/**
 * What was said after `earlier`, the summary before, as one text of at most about `most` tokens with it. The longest parts
 * are cut first, and the short ones stay. The summary is never cut: it is all there is of what it stands for.
 */
function fitted(earlier: readonly string[], parts: readonly string[], most: number): string {
  let longest = parts.reduce((length, part) => Math.max(length, part.length), 0);
  let text = [...earlier, ...parts].join('\n\n');

  while (estimateTextTokens(text) > most && longest > 1) {
    longest = Math.floor(longest / 2);
    text = [...earlier, ...parts.map((part) => cut(part, longest))].join('\n\n');
  }

  return text;
}

/**
 * The request that summarizes entries, in at most about `most` tokens: the chat may come from a model that takes more.
 * They go in as plain text, so the model reads the conversation instead of going on with it. Thinking is left out: what
 * was said and done tells the story. So are the notices the model gets again.
 */
export function summaryRequest(entries: readonly Entry[], instructions: string | null, most: number): Context {
  const told = entries.filter((entry) => !isRepeatable(entry));
  const isEarlier = (entry: Entry) => entry.kind === 'compaction';
  const said = (some: readonly Entry[]) => modelMessages(some).flatMap(spoken);
  const conversation = fitted(said(told.filter(isEarlier)), said(told.filter((entry) => !isEarlier(entry))), most);
  const focus = instructions === null ? '' : `\n\nAdditional focus: ${instructions}`;

  return {
    systemPrompt: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: `<conversation>\n${conversation}\n</conversation>\n\n${PROMPT}${focus}`,
        timestamp: Date.now(),
      },
    ],
  };
}

/** The summary in an answer, or undefined when there is none. One that reached the output limit is still worth having. */
export function summaryOf(message: AssistantMessage): string | undefined {
  const isCut = message.stopReason === 'length';

  if (message.stopReason !== 'stop' && !isCut) return undefined;
  const text = textOf(message.content).trim();

  return text && isCut ? `${text}\n[The summary was cut off here.]` : text || undefined;
}
