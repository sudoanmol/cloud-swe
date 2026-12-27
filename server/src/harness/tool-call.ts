import type { JsonObject, ToolCall } from '@earendil-works/pi-ai';
import { z } from 'zod';

/** The tool that runs those a chat's list leaves out, and those of MCP servers (tools/pair.ts). */
export const TOOL_CALL = 'tool_call';

const Arguments = z.record(z.string(), z.json());

/** What `tool_call` passes on, or undefined when it can't be read. Some models write it as a text that holds the JSON. */
export function passedOn(args: unknown): JsonObject | undefined {
  try {
    return Arguments.parse(typeof args === 'string' ? JSON.parse(args) : args);
  } catch {
    return undefined;
  }
}

/**
 * The arguments of `tool_call` as they were meant. Some models write `null` or an empty name for what they leave out, and
 * some write a tool's arguments beside `arguments`: dropped, a variable that lost its `value` would be removed.
 */
export function mended({ tool, server, arguments: args, read, ...beside }: JsonObject): JsonObject {
  const passed = passedOn(args ?? {});

  return {
    ...(tool && { tool }),
    ...(server && { server }),
    ...(read && { read }),
    // What can't be read stays as it is, to be refused.
    arguments: passed ? { ...beside, ...passed } : (args ?? {}),
  };
}

const Own = z.strictObject({ tool: z.string(), arguments: Arguments });

/**
 * The call that a call of `tool_call` stands for: one of the agent's own tools, with that tool's arguments. Any other
 * call is its own, also one of an MCP server's tool. Whatever asks which tool a call is for asks here.
 */
export function innerCall(asked: ToolCall): ToolCall {
  const own = asked.name === TOOL_CALL ? Own.safeParse(mended(asked.arguments)) : undefined;

  if (!own?.success) return asked;

  return innerCall({ ...asked, name: own.data.tool, arguments: own.data.arguments });
}

/** How the model calls a tool that isn't in its list, for a text that names the next step. */
export const through = (tool: string, args: JsonObject) =>
  `\`${TOOL_CALL}\` with ${JSON.stringify({ tool, arguments: args })}`;
