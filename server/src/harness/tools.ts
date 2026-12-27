import type { ImageContent, JsonObject, TextContent, ToolCall } from '@earendil-works/pi-ai';
import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation';
import { z } from 'zod';

import { type CallRef, type Diagnostic, type Instructions, type ToolResult } from './entries.ts';
import { boundOutput, keepLines } from './output.ts';

type Json = z.core.util.JSONType;

/** What a tool answers with. The model reads `output`; `details` and `structuredOutput` are for the app. */
export type ToolOutput = {
  output: string | (TextContent | ImageContent)[];
  isError?: boolean;
  details?: Json;
  structuredOutput?: Json;
  diagnostics?: Diagnostic[];
  /** The `AGENTS.md` files the model gets with it. */
  instructions?: Instructions;
  /** Set when the output is never cut, because the tool keeps it to a size of its own. */
  isWhole?: boolean;
};

/** The call a tool runs for. */
export type ToolCallContext = {
  ref: CallRef;
  conversationId: number;
  /** The run the call belongs to, and its first message. */
  runId: string;
  operationId: string;
  /** Whether a script makes the call. What it starts ends with the script. */
  inScript?: boolean;
  /** Aborted when the run is stopped, or the server. */
  signal: AbortSignal;
  /** Shows what the call has done so far. */
  progress: (update: { output?: string; details?: Json }) => void;
};

/** A tool as the harness runs it, its arguments not checked yet. */
export type Tool = {
  name: string;
  description: string;
  /** The arguments as a JSON schema. */
  parameters: JsonObject;
  /** Whether a call that a restart cut off may run again. Without it the model is told that it was cut off. */
  replay?: 'safe';
  /** For a call that may not: ends what is left of it after a restart, and says how far it came. Never throws. */
  cutOff?: (ref: CallRef) => Promise<string>;
  run: (args: ToolCall, call: ToolCallContext) => Promise<ToolOutput>;
};

const schemaOf = (parameters: z.ZodType): JsonObject => {
  const { $schema: _, ...schema } = z.toJSONSchema(parameters, {
    io: 'input',
    override: ({ jsonSchema }) => {
      // The bounds zod gives every whole number say nothing to a model.
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
    },
  });

  return z.record(z.string(), z.json()).parse(schema);
};

/**
 * A tool from its parameters and what it does. Arguments that nearly fit, such as a number in quotes, are repaired first,
 * and `prepare` can mend what models get wrong in this one.
 */
export function defineTool<S extends z.ZodType>({
  parameters,
  prepare = (args) => args,
  execute,
  ...tool
}: Pick<Tool, 'name' | 'description' | 'replay' | 'cutOff'> & {
  parameters: S;
  prepare?: (args: JsonObject) => JsonObject;
  execute: (args: z.output<S>, call: ToolCallContext) => ToolOutput | Promise<ToolOutput>;
}): Tool {
  const declared = { ...tool, parameters: schemaOf(parameters) };

  return {
    ...declared,
    async run(asked, call) {
      const args: unknown = validateToolArguments(declared, { ...asked, arguments: prepare(asked.arguments) });
      const parsed = parameters.safeParse(args);

      if (!parsed.success) throw new Error(`Invalid arguments for ${tool.name}:\n${z.prettifyError(parsed.error)}`);

      return execute(parsed.data, call);
    },
  };
}

const ERROR_LIMITS = { lines: 100, bytes: 4096 };

const failed = (toolName: string, message: string, code?: string, output = ''): ToolResult => ({
  toolName,
  content: output ? [{ type: 'text', text: output }] : [],
  isError: true,
  // An error can repeat what the model wrote, which may be a whole file.
  diagnostics: [{ severity: 'error', ...(code && { code }), message: keepLines(message, 'head', ERROR_LIMITS).text }],
});

/** The result of a call that was stopped, with what it had shown. */
export const abortedResult = (name: string, output?: string) =>
  failed(name, `Tool ${name} was aborted`, 'aborted', output);

/** The result of a call that a restart cut off, with what is known of how far it came. */
export const interruptedResult = (name: string, output?: string) =>
  failed(name, `Tool ${name} was interrupted and may have partially run`, 'interrupted', output);

/** The result of a call in an answer that reached the model's output limit. */
export const cutOffResult = (name: string) =>
  failed(
    name,
    `Tool ${name} was not run: your answer reached its output limit before it was complete. Do it in smaller steps.`,
    'cut_off',
  );

/** Runs one call to its result. It never throws: whatever goes wrong is something to tell the model. */
export async function runCall(tool: Tool | undefined, asked: ToolCall, call: ToolCallContext): Promise<ToolResult> {
  const { name } = asked;

  if (!tool) return failed(name, `Tool ${name} is not available`, 'tool_unavailable');

  try {
    const answer = await tool.run(asked, call);
    const { output, isError = false, details, structuredOutput, diagnostics = [], instructions } = answer;
    const content = typeof output === 'string' ? [{ type: 'text' as const, text: output }] : output;
    const bounded = answer.isWhole ? { content, diagnostics: [] } : boundOutput(content);

    return {
      toolName: name,
      content: bounded.content,
      isError,
      ...(details !== undefined && { details }),
      ...(structuredOutput !== undefined && { structuredOutput }),
      diagnostics: [...diagnostics, ...bounded.diagnostics],
      ...(instructions && { instructions }),
    };
  } catch (error) {
    return failed(name, error instanceof Error ? error.message : String(error));
  }
}
