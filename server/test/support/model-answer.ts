import { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { setTimeout } from 'node:timers/promises';

import { sessionTitle } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { Call } from './rig.ts';

/** The model a session asks for titles. */
const TITLE_MODEL_ID = 'claude-haiku-5-5';

const frame = (event: { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const messageStart = (model: string, inputTokens: number, cached = {}) => ({
  type: 'message_start',
  message: {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: 0, ...cached },
  },
});

export function modelAnswer(
  model: string,
  calls: readonly Call[] = [],
  { text = 'Test answer', inputTokens = 3 } = {},
) {
  const events = [
    messageStart(model, inputTokens),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    ...calls.flatMap((call, offset) => [
      {
        type: 'content_block_start',
        index: offset + 1,
        content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      },
      {
        type: 'content_block_delta',
        index: offset + 1,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) },
      },
      { type: 'content_block_stop', index: offset + 1 },
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ];

  return new Response(events.map(frame).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

/** An answer that breaks off with an error after its prompt was read, partly from the cache, and is paid for. */
export function brokenAnswer(model: string, message: string) {
  const events = [
    messageStart(model, 1000, { cache_read_input_tokens: 2000, cache_creation_input_tokens: 4000 }),
    { type: 'error', error: { type: 'invalid_request_error', message } },
  ];

  return new Response(events.map(frame).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

/**
 * A plain text answer streamed in `chunks` over time, as a long generation arrives. Dropped connections just end it.
 * With `hold`, it stays open after the last chunk until the promise resolves.
 */
export function streamedAnswer(model: string, chunks: readonly string[], delayMs: number, hold?: Promise<void>) {
  const encoder = new TextEncoder();

  const body = new NodeReadableStream<Uint8Array>({
    async start(controller) {
      const send = <Event extends { type: string }>(event: Event) => controller.enqueue(encoder.encode(frame(event)));

      try {
        send(messageStart(model, 3));
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });

        for (const text of chunks) {
          send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
          await setTimeout(delayMs);
        }

        await hold;
        send({ type: 'content_block_stop', index: 0 });
        send({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 5 },
        });
        send({ type: 'message_stop' });
        controller.close();
      } catch {
        // The reader went away with its server.
      }
    },
  });

  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

/** An Anthropic error response. */
export const providerError = (status: number, type: string, message: string) =>
  Response.json({ type: 'error', error: { type, message } }, { status });

// A title request offers no tools; its user message is text, whatever other blocks the adapter adds around it.
const TitleRequestBody = z.object({
  tools: z.never().optional(),
  messages: z.array(
    z.object({
      role: z.string(),
      content: z.union([
        z.string(),
        z
          .array(z.object({ type: z.string(), text: z.string().optional() }))
          .transform((blocks) => blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('')),
      ]),
    }),
  ),
});

/**
 * The message a session asks the title model about, or undefined for any other model request. A title request wraps
 * the first user message in `<message>` tags (`titleRequest` in `server/src/sessions/title.ts`).
 */
export function titledMessage(body: string): string | undefined {
  const request = TitleRequestBody.safeParse(JSON.parse(body));
  const user = request.data?.messages.find((message) => message.role === 'user');

  return user && /\n<message>\n([\s\S]*)\n<\/message>$/.exec(user.content)?.[1];
}

/** The title the scripted title model gives a message, once the session has cleaned its answer. */
export const generatedTitle = (message: string) => `About ${sessionTitle(message)}`;

/** The scripted title model's JSON answer, its title with the quotes and full stop a real model may add and the session removes. */
export const titleAnswer = (message: string) =>
  modelAnswer(TITLE_MODEL_ID, [], { text: JSON.stringify({ title: `"${generatedTitle(message)}."` }) });

/**
 * Every scripted model answers a title request first, before its own script, so the script sees only the agent's
 * requests. Undefined for any other request.
 */
export function answerTitle(body: string): Response | undefined {
  const message = titledMessage(body);

  return message === undefined ? undefined : titleAnswer(message);
}
