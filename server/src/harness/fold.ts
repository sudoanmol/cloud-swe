import type { Api, Model, ToolCall } from '@earendil-works/pi-ai';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { z } from 'zod';

import { callKey, type Entry, isAssistant, isResult, type ResultEntry, toolCalls, type ToolResult } from './entries.ts';

// Old output is folded: most of it is left out of what the model reads, for good, while the app still shows all of it.
// Every message after it then has to be written to the provider's cache again, so it is only done when the cache is gone
// and all of them are written anyway, such as when somebody comes back to a chat. The numbers come from Pikachu's
// `fold.cpp`.
const KEEP_NEWEST = 4;
const MIN_BYTES = 1000;

/**
 * How long a provider keeps a prompt at least. After that, all of it is written again anyway. Google may keep one for a
 * day, but promises no more than Anthropic does. It goes by the API, since a model behaves the same whoever is paid for it.
 */
export const cacheLifetime = (api: Api) => (api === 'openai-responses' ? 30 : 5) * 60_000;
const MIN_SAVED = 2500;

const HEAD_LINES = 2;
const TAIL_LINES = 3;
const NOTABLE_LINES = 16;
const NOTABLE_LENGTH = 260;
const NOTABLE =
  /error|fail|fatal|panic|exception|traceback|warning|assert|undefined reference|segmentation fault|caused by|abort|passed|test result|tests ran|ran \d|--- pass/i;

// The tools whose answer can be had again without doing anything twice; `read` has a rule of its own below. What any other
// tool said is only here, such as the number of a ticket that an MCP tool made, so it stays whole unless its output is in
// a file too. That holds for a long MCP answer as well: the server keeps only a chat's newest ones.
const ASKED_AGAIN = new Set([
  'web_search',
  'web_fetch',
  'tool_search',
  'bash_output',
  'task_status',
  'model_list',
  'thread_list',
  'thread_read',
]);

// Where all of a command's output is (tools/bash.ts, commands/background-tools.ts).
const Logged = z.object({ log: z.string() });
const ReadArguments = z.object({ path: z.string(), offset: z.number().optional(), limit: z.number().optional() });

export type Fold = { id: number; text: string };

/** What a result says, without its images. */
const textOf = ({ content }: Pick<ToolResult, 'content'>) =>
  content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/** The lines that answer the question pages were fetched for (tools/web/web-tools.ts), by their places. */
function answerLines(lines: readonly string[]): number[] {
  let isAnswer = false;

  return lines.flatMap((line, index) => {
    isAnswer = line.startsWith('Answer: ') || (isAnswer && line.trim() !== '');

    return isAnswer ? [index] : [];
  });
}

/** The start and the end of an output, and the lines between that say how it went. Undefined when that saves too little. */
export function foldedText(text: string, header: string): string | undefined {
  const lines = text.trimEnd().split('\n');
  const filled = lines.flatMap((line, index) => (line.trim() === '' ? [] : [index]));
  const ends = [...filled.slice(0, HEAD_LINES), ...answerLines(lines), ...filled.slice(-TAIL_LINES)];
  const notable = filled.filter((index) => {
    const line = lines[index] ?? '';

    return !ends.includes(index) && line.length <= NOTABLE_LENGTH && NOTABLE.test(line);
  });
  const kept = [...new Set([...ends, ...notable.slice(0, NOTABLE_LINES)])].sort((a, b) => a - b);

  const parts = [...kept, lines.length].flatMap((index, at) => {
    const left = index - (kept[at - 1] ?? -1) - 1;
    const line = lines[index];

    return [
      ...(left > 0 ? [`… ${left} ${left === 1 ? 'line' : 'lines'} left out …`] : []),
      ...(line === undefined ? [] : [line]),
    ];
  });

  const folded = [header, ...parts].join('\n');

  return folded.length * 2 <= text.length ? folded : undefined;
}

function foldOf(entry: ResultEntry, call: ToolCall | undefined): string | undefined {
  const { toolName, details } = entry.result;

  if (toolName !== 'read') {
    const logged = Logged.safeParse(details);

    if (!logged.success && !ASKED_AGAIN.has(toolName)) return undefined;
    const all = logged.success ? `. All of it: ${logged.data.log}` : '';

    return foldedText(textOf(entry.result), `[Old ${toolName} output, folded${all}]`);
  }

  const args = ReadArguments.safeParse(call?.arguments);

  if (!args.success) return undefined;
  const { path, offset, limit } = args.data;
  const lines =
    offset === undefined && limit === undefined ? '' : `:${offset ?? 1}-${limit ? (offset ?? 1) + limit - 1 : 'end'}`;

  return `[Folded read of ${path}${lines}. Call read again if you need it.]`;
}

const isLong = (entry: ResultEntry) =>
  Buffer.byteLength(textOf(entry.result)) >= MIN_BYTES && entry.result.content.every(({ type }) => type === 'text');

/** The tool calls in some entries, by what their results name them. */
const callsOf = (entries: readonly Entry[]) =>
  new Map(
    entries
      .filter(isAssistant)
      .flatMap(({ id, message }) =>
        toolCalls(message).map((call) => [callKey({ entryId: id, callId: call.id }), call]),
      ),
  );

type State = {
  /** The model the next answer is asked of. */
  model: Pick<Model<Api>, 'provider' | 'id'>;
  now: number;
  /** When the cache was last kept alive for a command (warming.ts), or 0. */
  warmedAt: number;
  /** Whether the context will be written to the cache again in any case. */
  isCold: boolean;
  /** The newest entry from before the chat's sandbox was replaced, or 0. */
  replacedAfter: number;
};

/**
 * Whether the provider has lost the context from its cache, as far as one can tell. After a summary that is so too, but
 * what the summary kept as it is stays so until the model has answered over it.
 */
function isCacheCold(entries: readonly Entry[], { model, now, warmedAt }: State): boolean {
  const newest = entries.findLast(isAssistant);
  const summary = entries[0]?.kind === 'compaction' ? entries[0].id : 0;

  if (!newest || newest.id < summary) return false;
  if (newest.message.provider !== model.provider || newest.message.model !== model.id) return true;

  return now - Math.max(Date.parse(newest.createdAt), warmedAt) > cacheLifetime(newest.message.api);
}

/**
 * What must stay as it is: a skill, which is instructions, an `AGENTS.md` the agent read itself, which it isn't given
 * again, an answer's own results, which the model hasn't read yet, and what came from a sandbox that is gone, whose files
 * nobody can read again.
 */
const mustStay = ({ id, call, result }: ResultEntry, newest: number | undefined, replacedAfter: number) =>
  id <= replacedAfter ||
  result.toolName === 'skill' ||
  call.entryId === newest ||
  (result.instructions ?? []).some(({ text }) => text === undefined);

/** The results to fold now: none while the provider has the context in its cache, or when that saves too little. */
export function foldsDue(entries: readonly Entry[], state: State): Fold[] {
  if (!state.isCold && !isCacheCold(entries, state)) return [];

  const calls = callsOf(entries);
  const newest = entries.findLast(isAssistant)?.id;

  const folds = entries
    .filter(isResult)
    .slice(0, -KEEP_NEWEST)
    .flatMap((entry) => {
      if (entry.folded !== undefined || mustStay(entry, newest, state.replacedAfter) || !isLong(entry)) return [];
      const text = foldOf(entry, calls.get(callKey(entry.call)));

      if (text === undefined) return [];

      return [{ id: entry.id, text, saved: estimateTextTokens(textOf(entry.result)) - estimateTextTokens(text) }];
    });

  return folds.reduce((sum, fold) => sum + fold.saved, 0) < MIN_SAVED ? [] : folds;
}
