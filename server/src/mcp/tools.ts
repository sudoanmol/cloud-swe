import type { ImageContent, JsonObject } from '@earendil-works/pi-ai';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import { keepLines } from '../harness/output.ts';
import { TOOL_CALL } from '../harness/tool-call.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { checkedArguments, type ToolCallContext, type ToolOutput } from '../harness/tools.ts';
import { redactKnown } from '../lib/redact.ts';
import { cutText } from '../lib/text.ts';
import { text } from '../lib/tool-result.ts';
import { McpFailure } from './failures.ts';
import { type Offer, schemaText } from './listing.ts';
import { type McpServer, secretsOf } from './servers.ts';

/** What the tools need of a chat. No sandbox: a call never wakes one. */
type McpHost = Pick<ToolHost, 'mcp' | 'store'>;

// What the model gets of one answer: all of it up to a limit, or its start and its end. Lines are counted too, so that
// the harness, which cuts at 2000 of them, never cuts it again.
const WHOLE = { bytes: 14 * 1024, lines: 1900 };
const HEAD = { bytes: 10 * 1024, lines: 1300 };
const TAIL = { bytes: 4 * 1024, lines: 500 };

/** What is kept of one answer at most, in characters: a server could fill the disk. */
const LONGEST_ANSWER = 8_000_000;

/** How many long answers a chat keeps, the newest. */
const KEPT_ANSWERS = 20;

/** The start of `rest` that fits, and how much of `rest` that uses up. */
function start(rest: string, limits: typeof WHOLE) {
  const kept = keepLines(rest, 'head', limits);
  if (!kept.limit) return { text: rest, used: rest.length };

  // The newline after the last whole line was read with it.
  return { text: kept.text, used: kept.text.length + (kept.lines > 0 ? 1 : 0) };
}

const readOn = (id: number, offset: number) => `\`${TOOL_CALL}\` with ${JSON.stringify({ read: { id, offset } })}`;

/** An answer as the model gets it. The whole of a long one is stored with the chat. */
function shown({ sql }: StateDb, sessionId: string, answer: string): string {
  if (!keepLines(answer, 'head', WHOLE).limit) return answer;
  const whole = cutText(answer, LONGEST_ANSWER).toWellFormed();

  const { lastInsertRowid } = sql
    .query('INSERT INTO mcp_answers (session_id, text) VALUES (?, ?)')
    .run(sessionId, whole);

  sql
    .query(
      'DELETE FROM mcp_answers WHERE session_id = ? AND id NOT IN (SELECT id FROM mcp_answers WHERE session_id = ? ORDER BY id DESC LIMIT ?)',
    )
    .run(sessionId, sessionId, KEPT_ANSWERS);

  const head = start(whole, HEAD);
  const tail = keepLines(whole.slice(head.used), 'tail', TAIL).text;
  const left = whole.length - head.used - tail.length;

  return [
    head.text,
    `[${left} of ${whole.length} characters left out here. Read them, until ${KEPT_ANSWERS} more long answers have come: ${readOn(Number(lastInsertRowid), head.used)}]`,
    tail,
  ].join('\n\n');
}

/** A further part of an answer stored with this chat. */
export function readAnswer({ store }: McpHost, { id, offset }: { id: number; offset: number }): ToolOutput {
  const { sql } = store.db;
  const whole = sql
    .query<{ text: string }, [number, string]>('SELECT text FROM mcp_answers WHERE id = ? AND session_id = ?')
    .get(id, store.id)?.text;

  if (whole === undefined)
    return text(`This chat has no stored answer ${id}. It keeps the newest ${KEPT_ANSWERS}.`, true);
  if (offset >= whole.length) return text(`That answer has ${whole.length} characters, so nothing is left to read.`);

  const { text: read, used } = start(whole.slice(offset), WHOLE);
  const end = offset + used;
  const rest = end < whole.length ? `Read on: ${readOn(id, end)}` : 'That was its end.';

  return text(`${read}\n\n[Characters ${offset} to ${end} of ${whole.length}. ${rest}]`);
}

type Block = CallToolResult['content'][number];

/** A part of an answer that isn't an image, as text. */
function blockText(block: Exclude<Block, { type: 'image' }>): string {
  if (block.type === 'text') return block.text;
  if (block.type === 'resource_link') return `${block.title ?? block.name}: ${block.uri}`;
  if (block.type === 'audio') return `[Audio of type ${block.mimeType}, which can't be shown]`;
  const { resource } = block;

  return 'text' in resource ? `${resource.uri}\n${resource.text}` : `[${resource.uri}, which is no text]`;
}

/** A tool's whole answer, without anything the server was given to sign in. */
type McpAnswer = {
  text: string;
  images: ImageContent[];
  isError: boolean;
};

function answerOf(
  host: McpHost,
  server: McpServer,
  { content, structuredContent, isError }: CallToolResult,
): McpAnswer {
  const texts = content.flatMap((block) => (block.type === 'image' ? [] : [blockText(block)]));
  // A server that answers with both says the same in both.
  if (content.length === 0 && structuredContent !== undefined) texts.push(JSON.stringify(structuredContent, null, 2));
  // Read again: a refresh during the call brings new tokens.
  const now = host.mcp.servers.configured(server.id) ?? server;

  return {
    text: redactKnown(texts.join('\n\n'), [...secretsOf(server), ...secretsOf(now)]),
    images: content.flatMap((block) =>
      block.type === 'image' ? [{ type: 'image' as const, data: block.data, mimeType: block.mimeType }] : [],
    ),
    isError: isError ?? false,
  };
}

const TypeName = z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/**
 * What a tool takes, as far as this server checks it: which arguments it must have, and the type of each. Patterns,
 * references and the rest of the schema are left to the MCP server, whose own they are.
 */
const Checked = z.object({
  type: z.literal('object').catch('object'),
  properties: z
    .record(z.string(), z.object({ type: z.union([TypeName, z.array(TypeName)]).optional() }).catch({}))
    .catch({}),
  required: z.array(z.string()).catch([]),
});

const list = (names: readonly string[]) => names.join(', ') || 'none';

function serverNamed({ mcp }: Pick<McpHost, 'mcp'>, name: string): McpServer {
  const servers = mcp.servers.all();
  const server = servers.find((one) => one.name === name);

  if (!server)
    throw new Error(
      `No MCP server is called ${name}. There are: ${list(servers.map((one) => one.name))}. Your own tools have no \`server\`.`,
    );

  return server;
}

/**
 * What the servers offer, or the one that is named, asked side by side, so a slow one holds up no other. `notes` says
 * which didn't answer.
 */
export async function mcpOffers(
  host: Pick<McpHost, 'mcp'>,
  server: string | undefined,
  signal: AbortSignal,
): Promise<{ offers: Offer[]; notes: string[] }> {
  const { mcp } = host;
  const servers = server === undefined ? mcp.servers.all() : [serverNamed(host, server)];

  const asked = await Promise.all(
    servers.map(async (one) => {
      try {
        return { offers: (await mcp.tools(one, signal)).map((tool) => ({ server: one.name, tool })), notes: [] };
      } catch (error) {
        if (!(error instanceof McpFailure)) throw error;

        return { offers: [], notes: [`${one.name}: its tools can't be listed. ${error.message}`] };
      }
    }),
  );

  return { offers: asked.flatMap((one) => one.offers), notes: asked.flatMap((one) => one.notes) };
}

/** A server's tool's answer. Throws what the model should know when there is none. */
async function answerFrom(
  host: McpHost,
  { server: name, tool: toolName, arguments: args }: { server: string; tool: string; arguments: JsonObject },
  { ref, signal }: Pick<ToolCallContext, 'ref' | 'signal'>,
): Promise<McpAnswer> {
  const { mcp } = host;
  const server = serverNamed(host, name);

  try {
    const tool = await mcp.tool(server, toolName, signal);

    if (!tool) throw new Error(`${name} has no tool called ${toolName}. Find its tools with \`tool_search\`.`);

    const checked = checkedArguments(
      { name: toolName, description: tool.description, parameters: Checked.parse(tool.inputSchema) },
      { type: 'toolCall', id: ref.callId, name: toolName, arguments: args },
      schemaText(tool),
    );

    const checkedArgs = z.record(z.string(), z.json()).parse(checked);

    return answerOf(host, server, await mcp.call(server.id, tool, checkedArgs, signal));
  } catch (error) {
    if (!(error instanceof McpFailure)) throw error;

    const after = error.mayHaveRun
      ? 'The tool may have run all the same. Check what it did before you call it again.'
      : 'The tool was not run.';

    throw new Error(`${name}: ${error.message} ${after}`, { cause: error });
  }
}

/** Runs a tool of an MCP server, and stores its answer with the chat when it is too long to show whole. */
export async function callMcp(
  host: McpHost,
  asked: { server: string; tool: string; arguments: JsonObject },
  call: Pick<ToolCallContext, 'ref' | 'signal'>,
): Promise<ToolOutput> {
  const { text: whole, images, isError } = await answerFrom(host, asked, call);
  const { db, id } = host.store;

  return { output: [{ type: 'text', text: shown(db, id, whole) || '(no text)' }, ...images], isError };
}
