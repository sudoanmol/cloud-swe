/**
 * Path: server/test/model-answer.ts
 * Used by: server/test/{attachments.test,background-recovery.test,background.test,browser.test,compaction.test,controls.test,credentials.test,delta-stream.test,e2b-live.test,egress.test,ended-run.test,environment-delivery.test,git-env,held-rig,interaction.test,lifecycle-rig,lifecycle.test,long-response.test,messages.test,model-choice.test,model-errors.test,network-proxy.test,revyl.test,rewind.test,secret-requests.test,sent-marks.test,session-list.test,session-search.test,session-title.test,sse-disconnect.test,tools.test,transcript.test}.ts.
 * Purpose: Builds the Anthropic streaming and error responses tests answer model requests with, and the scripted title model every test's model double answers title requests with first.
 */

import { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { setTimeout } from 'node:timers/promises';

import { sessionTitle } from '@cloud-swe/protocol';
import { Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import type { Call } from './rig.ts';

/** The model a session asks for titles. */
const TITLE_MODEL_ID = 'claude-haiku-5-5';

const frame = (event: { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const messageStart = (model: string, inputTokens: number) => ({
  type: 'message_start',
  message: {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: 0 },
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

  return new WorkerResponse(events.map(frame).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

/** A plain text answer streamed in `chunks` over time, as a long generation arrives. Dropped connections just end it. */
export function streamedAnswer(model: string, chunks: readonly string[], delayMs: number) {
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

        send({ type: 'content_block_stop', index: 0 });
        send({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 5 },
        });
        send({ type: 'message_stop' });
        controller.close();
      } catch {
        // The reader went away with its Worker.
      }
    },
  });

  return new WorkerResponse(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

/** An Anthropic error response. */
export const providerError = (status: number, type: string, message: string) =>
  WorkerResponse.json({ type: 'error', error: { type, message } }, { status });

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
export function answerTitle(body: string): WorkerResponse | undefined {
  const message = titledMessage(body);

  return message === undefined ? undefined : titleAnswer(message);
}
