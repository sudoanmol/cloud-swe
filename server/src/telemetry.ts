import type { Api, AssistantMessage, AssistantMessageEvent, Message, Model, Usage } from '@earendil-works/pi-ai';
import { type Context, ROOT_CONTEXT, type Span, SpanStatusCode, trace, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, type SpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';
import { z } from 'zod';

import type { StateDb } from './db/state.ts';
import type { Env } from './env.ts';
import { attachmentOf, type CallRef, callKey, ImageBlock, type ToolResult } from './harness/entries.ts';
import type { RunModel } from './harness/store.ts';
import { TOOL_CALL } from './harness/tool-call.ts';
import { waitAtMost } from './lib/concurrency.ts';
import { logEvent } from './lib/errors.ts';
import { redactSecrets } from './lib/redact.ts';
import { cutText } from './lib/text.ts';
import { sessionCreation } from './sandboxes/store.ts';

type TraceEnv = Pick<
  Env,
  'OTEL_EXPORTER_OTLP_ENDPOINT' | 'OTEL_SERVICE_NAME' | 'OTEL_CAPTURE_CONTENT' | 'EVAL_TASK_ID' | 'EVAL_VARIANT'
>;

type Attributes = Parameters<Span['setAttributes']>[0];

// What a trace may hold of one input or output, in characters. The largest batch then stays under a few megabytes.
const MAX_CONTENT = 32_000;
const BATCH = 32;
const FLUSH_WITHIN_MS = 3000;

// Set while traces are sent. Without it nothing here makes a span, reads a secret or opens a connection.
let active: { env: TraceEnv; db: StateDb; provider: TracerProvider; tracer: Tracer } | undefined;

/** Keeps the benchmark's runs and the chats that scripts start apart from a person's, in every view of Langfuse. */
type TraceEnvironment = 'app' | 'testing' | 'eval';

type Run = {
  span: Span;
  context: Context;
  environment: TraceEnvironment;
  tags: string[];
  // Open tool calls, by the key of each.
  tools: Map<string, Span>;
  turns: number;
  compactions: number;
  output: string | undefined;
};

/** The run each session is in, by session ID. */
const runs = new Map<string, Run>();

/** Says when sending starts to fail and when it works again. The spans of a failed batch are lost, and nothing waits. */
function reported(exporter: SpanExporter): SpanExporter {
  let failing = false;

  return {
    export(spans, done) {
      exporter.export(spans, (result) => {
        // `code` is 0 for success. The error's text may hold the answer of the service, so it isn't logged.
        const failed = result.code !== 0;
        if (failed !== failing)
          logEvent(failed ? 'Traces are not being sent' : 'Traces are being sent again', {}, failed ? 'warn' : 'info');
        failing = failed;
        done(result);
      });
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: async () => exporter.forceFlush?.(),
  };
}

/** Sends traces from now on, if the settings name where to. The exporter reads the address and its key itself. */
export function startTelemetry(env: TraceEnv, db: StateDb): void {
  if (active || !env.OTEL_EXPORTER_OTLP_ENDPOINT) return;

  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': env.OTEL_SERVICE_NAME }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: reported(new OTLPTraceExporter()),
        scheduledDelayMillis: 2000,
        exportTimeoutMillis: 5000,
        maxQueueSize: 512,
        maxExportBatchSize: BATCH,
      }),
    ],
  });

  active = { env, db, provider, tracer: provider.getTracer('cloud-swe') };
}

/** Ends every open run and sends what is left, within three seconds. */
export async function stopTelemetry(): Promise<void> {
  if (!active) return;
  const { provider } = active;
  for (const sessionId of runs.keys()) finishRun(sessionId, 'interrupted');
  active = undefined;
  await waitAtMost(FLUSH_WITHIN_MS, () => provider.shutdown());
}

// An image, or anything else, as base64: in a data URL, or a long run of nothing else, also cut into lines, whose ends are
// escaped inside JSON.
const BASE64 =
  /(?:data:[\w/+.-]+;base64,)?(?:[A-Za-z0-9+/_-]{1024,}|(?:[A-Za-z0-9+/]{60,76}(?:\n|\\n)){14,}[A-Za-z0-9+/]*)={0,2}/g;

// A value the agent sets is no secret the server knows until the call has stored it, and is traced before that.
const NEW_VARIABLE = 'set_environment_variable';
// The call itself, or what `tool_call` passes on.
const NewVariable = z.union([
  z.looseObject({ name: z.literal(NEW_VARIABLE), arguments: z.unknown().optional() }),
  z.looseObject({ tool: z.literal(NEW_VARIABLE), arguments: z.unknown().optional() }),
]);

/** Arguments without the value in them, or nothing of what isn't an object, such as one that a model wrote as a text. */
function withoutValue(args: unknown) {
  const { data } = z.record(z.string(), z.unknown()).safeParse(args);
  if (!data) return { value: '[redacted]' };

  return 'value' in data ? { ...data, value: '[redacted]' } : data;
}

/** `value` as text a trace may hold: no secret, no image data, and not too long. */
export function redactForTrace(value: unknown, secrets: readonly string[]): string {
  const text =
    typeof value === 'string'
      ? value
      : (JSON.stringify(value, (_key, item: unknown) => {
          // Before it is escaped, which a value with a quote or a line break in it would not be recognised after.
          if (typeof item === 'string') return redactSecrets(item, secrets);
          const setting = NewVariable.safeParse(item);
          // A model that gets the shape wrong writes the value beside the arguments.
          if (setting.success)
            return { ...withoutValue(setting.data), arguments: withoutValue(setting.data.arguments) };
          const image = ImageBlock.safeParse(item);

          if (!image.success) return item;
          const { data, mimeType } = image.data;
          const attachmentId = attachmentOf(data);

          return attachmentId
            ? { type: 'image', attachmentId, mediaType: mimeType }
            : { type: 'image', mediaType: mimeType, bytes: Math.floor((data.length * 3) / 4) };
        }) ?? '');

  // Secrets go first: cutting could leave half of one, which nothing recognises.
  const clean = redactSecrets(text, secrets).replace(BASE64, (data) => `[base64, ${data.length} characters]`);

  if (clean.length <= MAX_CONTENT) return clean;
  const half = MAX_CONTENT / 2;

  return `${cutText(clean, half)}\n[${clean.length - MAX_CONTENT} characters cut]\n${cutText(clean, half, clean.length - half)}`;
}

/** Starts a span in the session's run, or as a trace of its own when it is in none. */
function startSpan(sessionId: string, name: string, attributes: Attributes, parent?: Span): Span | undefined {
  if (!active) return undefined;
  const { env, db, tracer } = active;
  const run = runs.get(sessionId);
  const context = parent ? trace.setSpan(ROOT_CONTEXT, parent) : (run?.context ?? ROOT_CONTEXT);

  // Langfuse filters each span by itself, so every one carries what its trace is about.
  return tracer.startSpan(
    name,
    {
      attributes: {
        'langfuse.session.id': sessionId,
        'langfuse.environment': run?.environment ?? environmentOf(env, db, sessionId),
        'langfuse.trace.name': 'agent.run',
        'langfuse.trace.tags': run?.tags ?? tagsOf(env),
        ...(env.EVAL_TASK_ID && { 'langfuse.trace.metadata.eval_task_id': env.EVAL_TASK_ID }),
        ...(env.EVAL_VARIANT && {
          'cloud_swe.variant': env.EVAL_VARIANT,
          'langfuse.trace.metadata.variant': env.EVAL_VARIANT,
        }),
        ...attributes,
      },
    },
    context,
  );
}

function environmentOf(env: TraceEnv, db: StateDb, sessionId: string): TraceEnvironment {
  if (env.EVAL_TASK_ID) return 'eval';

  return sessionCreation(db, sessionId)?.isTest ? 'testing' : 'app';
}

const tagsOf = (env: TraceEnv, model?: RunModel) => [
  ...(model ? [model.provider, model.id] : []),
  ...(env.EVAL_TASK_ID ? [env.EVAL_TASK_ID] : []),
];

function endSpan(span: Span, error?: string) {
  if (error !== undefined) span.setStatus({ code: SpanStatusCode.ERROR, message: error });
  span.end();
}

function finishRun(sessionId: string, outcome: string) {
  const run = runs.get(sessionId);

  if (!run) return;
  runs.delete(sessionId);
  // A tool that was stopped never reported its end.
  for (const tool of run.tools.values()) endSpan(tool, 'unfinished');

  run.span.setAttributes({
    'cloud_swe.outcome': outcome,
    'cloud_swe.turns': run.turns,
    'cloud_swe.compactions': run.compactions,
    ...(run.output !== undefined && { 'langfuse.observation.output': run.output }),
  });
  endSpan(run.span, outcome === 'answer' ? undefined : outcome);
}

/** Traces a sandbox being created, copied, woken or waited for. `work` answers with why it failed, or undefined. */
export async function tracedWake<T>(
  sessionId: string,
  how: 'create' | 'copy' | 'resume' | 'wait',
  work: () => Promise<T>,
  refusalOf: (result: T) => string | undefined,
): Promise<T> {
  const span = startSpan(sessionId, 'sandbox.wake', { 'cloud_swe.wake': how });

  if (!span) return work();

  try {
    const result = await work();
    endSpan(span, refusalOf(result));

    return result;
  } catch (error) {
    endSpan(span, 'failed');
    throw error;
  }
}

/** What a request to the model is for: the agent's next step, a summary, the title or the cache. */
type ChatPurpose = 'answer' | 'compaction' | 'title' | 'warming';

/** Traces one chat. Every part of a run is a child of its `agent.run`. */
export class SessionTrace {
  readonly #id: string;
  readonly #secrets: () => string[];

  /** `secrets` gives every value the server knows that no trace may hold. */
  constructor(id: string, secrets: () => string[]) {
    this.#id = id;
    this.#secrets = secrets;
  }

  #content(name: 'input' | 'output', value: unknown): Record<string, string> {
    if (!active?.env.OTEL_CAPTURE_CONTENT || value === undefined) return {};

    try {
      return { [`langfuse.observation.${name}`]: redactForTrace(value, this.#secrets()) };
    } catch {
      // A trace is never worth a chat.
      return { [`langfuse.observation.${name}`]: '[not traced]' };
    }
  }

  /** Starts the trace of a run, unless the chat is in one. Returns whether it did. */
  beginRun(model: RunModel, input: unknown): boolean {
    if (!active || runs.has(this.#id)) return false;
    const tags = tagsOf(active.env, model);
    const environment = environmentOf(active.env, active.db, this.#id);

    const span = startSpan(this.#id, 'agent.run', {
      'langfuse.observation.type': 'agent',
      'langfuse.trace.tags': tags,
      ...this.#content('input', input),
    });

    if (!span) return false;
    const context = trace.setSpan(ROOT_CONTEXT, span);
    runs.set(this.#id, {
      span,
      context,
      environment,
      tags,
      tools: new Map(),
      turns: 0,
      compactions: 0,
      output: undefined,
    });

    return true;
  }

  /** Ends the run's trace. Any outcome but `answer` marks it as failed. */
  endRun(outcome: string): void {
    finishRun(this.#id, outcome);
  }

  toolStarted(ref: CallRef, name: string, input: unknown): void {
    const run = runs.get(this.#id);

    if (!run) return;

    const span = startSpan(this.#id, `tool.${mcpToolName(name, input) ?? name}`, {
      'langfuse.observation.type': 'tool',
      'gen_ai.tool.name': name,
      ...this.#content('input', name === NEW_VARIABLE ? withoutValue(input) : input),
    });

    if (span) run.tools.set(callKey(ref), span);
  }

  toolEnded(ref: CallRef, { content, isError, diagnostics }: ToolResult): void {
    const tools = runs.get(this.#id)?.tools;
    const span = tools?.get(callKey(ref));

    if (!span) return;
    tools?.delete(callKey(ref));
    // Why a call failed is only in its diagnostics.
    span.setAttributes(this.#content('output', isError ? [content, diagnostics] : content));
    endSpan(span, isError ? 'tool_error' : undefined);
  }

  /**
   * Traces one request to the model. The result is given every event of its answer, whose errors must be the server's
   * own text. Undefined when traces are off.
   */
  modelRequest(
    model: Model<Api>,
    messages: readonly Message[],
    purpose: ChatPurpose,
  ): ((event: AssistantMessageEvent) => void) | undefined {
    if (!active) return undefined;
    const run = runs.get(this.#id);
    const started = Date.now();
    const compaction = purpose === 'compaction' ? startSpan(this.#id, 'agent.compaction', {}) : undefined;

    const span = startSpan(
      this.#id,
      purpose === 'warming' ? 'cache.warming' : 'gen_ai.chat',
      {
        'langfuse.observation.type': 'generation',
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': model.provider,
        'gen_ai.request.model': model.id,
        'cloud_swe.purpose': purpose,
        'cloud_swe.messages': messages.length,
        ...this.#content('input', newMessages(messages)),
      },
      compaction,
    );

    if (!span) return undefined;
    let first = false;

    const end = (message: AssistantMessage, error?: string) => {
      const output = this.#content('output', message.content);
      span.setAttributes({ ...usageAttributes(message.usage), 'gen_ai.response.finish_reasons': [message.stopReason] });
      span.setAttributes(output);
      endSpan(span, error);
      if (compaction) endSpan(compaction, error);

      if (!run || error !== undefined) return;
      if (purpose === 'compaction') run.compactions++;

      if (purpose === 'answer') {
        run.turns++;
        run.output = output['langfuse.observation.output'];
      }
    };

    return (event) => {
      if (event.type === 'done') return end(event.message);
      if (event.type === 'error') return end(event.error, event.error.errorMessage ?? event.reason);

      if (first || event.type === 'start') return;
      first = true;

      span.setAttributes({
        'cloud_swe.ttft_ms': Date.now() - started,
        'langfuse.observation.completion_start_time': new Date().toISOString(),
      });
    };
  }
}

const McpCall = z.object({ server: z.string().regex(/^[\w-]{1,64}$/), tool: z.string().regex(/^[\w./-]{1,128}$/) });

/** `mcp.<server>.<tool>` for a call of an MCP server's tool, so that a trace tells them apart. */
function mcpToolName(name: string, input: unknown): string | undefined {
  const call = name === TOOL_CALL ? McpCall.safeParse(input) : undefined;

  return call?.success ? `mcp.${call.data.server}.${call.data.tool}` : undefined;
}

/** What a request adds to the one before it. The rest is in the run's earlier spans, and would be sent with each. */
function newMessages(messages: readonly Message[]): readonly Message[] {
  const answered = messages.findLastIndex(({ role }) => role === 'assistant');

  return answered >= 0 ? messages.slice(answered + 1) : messages.filter(({ role }) => role !== 'system');
}

function usageAttributes({ input, output, cacheRead, cacheWrite, cost }: Usage): Attributes {
  return {
    // OpenTelemetry counts cached tokens as input; Langfuse, below, adds up its parts.
    'gen_ai.usage.input_tokens': input + cacheRead + cacheWrite,
    'gen_ai.usage.output_tokens': output,
    'gen_ai.usage.cache_read.input_tokens': cacheRead,
    'gen_ai.usage.cache_creation.input_tokens': cacheWrite,
    'langfuse.observation.usage_details': JSON.stringify({
      input,
      output,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    }),
    'langfuse.observation.cost_details': JSON.stringify({
      input: cost.input,
      output: cost.output,
      cache_read_input_tokens: cost.cacheRead,
      cache_creation_input_tokens: cost.cacheWrite,
      total: cost.total,
    }),
  };
}
