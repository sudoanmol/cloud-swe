import { z } from 'zod';

const Text = z.object({ type: z.literal('text'), text: z.string() });

const Result = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
  content: z.union([z.string(), z.array(Text)]).optional(),
});

const Request = z.object({
  messages: z.array(
    z.object({
      content: z.union([z.string(), z.array(z.union([Result, z.object({ type: z.string() }).transform(() => null)]))]),
    }),
  ),
});

// Inspect actual tool results, not an earlier assistant's script containing the expected text.
export function toolResults(body: string) {
  return Request.parse(JSON.parse(body)).messages.flatMap(({ content }) => {
    if (!Array.isArray(content)) return [];

    return content.flatMap((block) =>
      block === null
        ? []
        : [
            {
              callId: block.tool_use_id,
              isError: block.is_error ?? false,
              output: Array.isArray(block.content)
                ? block.content.map(({ text }) => text).join('\n')
                : (block.content ?? ''),
            },
          ],
    );
  });
}

/** Whether a request to the model is a subagent's: its task tells it so. */
export const isSubagents = (body: string) => body.includes('You are a subagent: you work for the agent that made you');

const Texts = z.object({
  messages: z.array(
    z.object({
      role: z.string(),
      content: z.union([z.string(), z.array(z.union([Text, z.object({ type: z.string() }).transform(() => null)]))]),
    }),
  ),
});

/** The report of a subagent that is new in a request to the model, as its parent's agent reads it. */
export function newReport(body: string): string | undefined {
  const content = Texts.parse(JSON.parse(body)).messages.findLast(({ role }) => role === 'user')?.content ?? '';
  const texts = typeof content === 'string' ? [content] : content.map((block) => block?.text ?? '');

  return texts.find((text) => text.startsWith('[Report of your subagent'));
}
