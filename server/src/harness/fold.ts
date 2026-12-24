import type { Api, Model, ToolCall } from '@earendil-works/pi-ai';
import { estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { z } from 'zod';

import {
  callKey,
  type Entry,
  isAssistant,
  isResult,
  modelMessage,
  type ResultEntry,
  toolCalls,
  type ToolResult,
} from './entries.ts';

// Old output is folded: most of it is left out of what the model reads, for good, while the app still shows all of it.
// That saves reading it from the cache with each later request, but the messages after it have to be written to the cache
// again. The numbers and the test come from Pikachu's `fold.cpp`.
const KEEP_NEWEST = 4;
const MIN_BYTES = 1000;

// The provider forgets a prompt after this long, and then all of it is written again anyway.
const CACHE_MS = 5 * 60_000;
const MIN_SAVED_COLD = 2500;
const MIN_SAVED_WARM = 10_000;
const MIN_RESULTS_WARM = 12;
const MIN_REQUESTS_BETWEEN = 18;

const HEAD_LINES = 2;
const TAIL_LINES = 3;
const NOTABLE_LINES = 16;
const NOTABLE_LENGTH = 260;
const NOTABLE =
  /error|fail|fatal|panic|exception|traceback|warning|assert|undefined reference|segmentation fault|caused by|abort|passed|test result|tests ran|ran \d|--- pass/i;

// How a long answer of an MCP server says to read the rest of it (mcp/tools.ts). Without it, only a second call would.
const READ_ON = 'mcp_call with read:';

// Where all of a command's output is (tools/bash.ts).
const Logged = z.object({ log: z.string() });
const ReadArguments = z.object({ path: z.string(), offset: z.number().optional(), limit: z.number().optional() });

export type Fold = { id: number; text: string };

/** What a result says, without its images. */
export const textOf = ({ content }: Pick<ToolResult, 'content'>) =>
  content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/** The start and the end of an output, and the lines between that say how it went. Undefined when that saves too little. */
export function foldedText(text: string, header: string): string | undefined {
  const lines = text.trimEnd().split('\n');
  const filled = lines.flatMap((line, index) => (line.trim() === '' ? [] : [index]));
  const ends = [
    ...filled.slice(0, HEAD_LINES),
    ...filled.filter((index) => lines[index]?.includes(READ_ON)),
    ...filled.slice(-TAIL_LINES),
  ];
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

/** Which of the context's results say the same as an earlier one that the model can still see, by the entry of that one. */
export function repeats(entries: readonly Entry[]): Map<number, number> {
  const calls = callsOf(entries);
  const seen = new Map<string, number>();
  const found = new Map<number, number>();

  for (const entry of entries.filter(isResult)) {
    if (entry.folded !== undefined || !isLong(entry)) continue;
    const { toolName, isError } = entry.result;
    const key = JSON.stringify([toolName, calls.get(callKey(entry.call))?.arguments, isError, textOf(entry.result)]);
    const first = seen.get(key);
    if (first === undefined) seen.set(key, entry.id);
    else found.set(entry.id, first);
  }

  return found;
}

const isLong = (entry: ResultEntry) =>
  Buffer.byteLength(textOf(entry.result)) >= MIN_BYTES && entry.result.content.every(({ type }) => type === 'text');

/** The tool calls in some entries, by what their results name them. */
export const callsOf = (entries: readonly Entry[]) =>
  new Map(
    entries
      .filter(isAssistant)
      .flatMap(({ id, message }) =>
        toolCalls(message).map((call) => [callKey({ entryId: id, callId: call.id }), call]),
      ),
  );

type State = {
  model: Pick<Model<Api>, 'id' | 'cost'>;
  /** The newest answer when results were last folded. */
  lastFold: number;
  now: number;
  /** When the cache was last kept alive for a command (warming.ts), or 0. */
  warmedAt: number;
  /** Whether the context will be written to the cache again in any case. */
  isCold: boolean;
  /** Whether a repeated result is shown as a pointer to the first, which must then stay. */
  hasPointers: boolean;
};

/** Whether the provider still has the context in its cache, as far as one can tell. */
function isCacheCold(entries: readonly Entry[], model: string, now: number, warmedAt: number): boolean {
  const newest = entries.findLast(isAssistant);
  const summary = entries[0]?.kind === 'compaction' ? entries[0].id : 0;

  if (!newest || newest.id < summary || newest.message.model !== model) return true;

  return now - Math.max(Date.parse(newest.createdAt), warmedAt) > CACHE_MS;
}

/**
 * What must stay as it is: a skill, which is instructions, an `AGENTS.md` the agent read itself, which it isn't given
 * again, and an answer's own results, which the model hasn't read yet.
 */
const mustStay = ({ call, result }: ResultEntry, newest: number | undefined) =>
  result.toolName === 'skill' ||
  call.entryId === newest ||
  (result.instructions ?? []).some(({ text }) => text === undefined);

/** The results worth folding now: none while what that saves is less than what it costs. */
export function foldsDue(
  entries: readonly Entry[],
  { model, lastFold, now, warmedAt, isCold, hasPointers }: State,
): Fold[] {
  const calls = callsOf(entries);
  const pointers = hasPointers ? repeats(entries) : new Map<number, number>();
  const pinned = new Set([...pointers.keys(), ...pointers.values()]);
  const answers = entries.filter(isAssistant);
  const newest = answers.at(-1)?.id;

  const folds = entries
    .filter(isResult)
    .slice(0, -KEEP_NEWEST)
    .flatMap((entry) => {
      if (entry.folded !== undefined || mustStay(entry, newest) || pinned.has(entry.id) || !isLong(entry)) return [];
      const text = foldOf(entry, calls.get(callKey(entry.call)));

      if (text === undefined) return [];

      return [{ id: entry.id, text, saved: estimateTextTokens(textOf(entry.result)) - estimateTextTokens(text) }];
    });

  const [first] = folds;
  const saved = folds.reduce((sum, fold) => sum + fold.saved, 0);

  if (!first || saved < MIN_SAVED_COLD) return [];
  if (isCold || isCacheCold(entries, model.id, now, warmedAt)) return folds;

  const since = answers.filter(({ id }) => id > lastFold).length;

  if (folds.length < MIN_RESULTS_WARM || saved < MIN_SAVED_WARM || since < MIN_REQUESTS_BETWEEN) return [];
  const { input, cacheRead, cacheWrite } = model.cost;

  // From the first fold on, as it will be once folded.
  const rewritten = entries.reduce((sum, entry) => {
    const message = entry.id < first.id ? undefined : modelMessage(entry);

    return message ? sum + estimateMessageTokens(message) : sum;
  }, -saved);

  // How many requests are still to come is a guess, which grows with the conversation.
  const left = Math.min(20, Math.max(8, 0.35 * answers.length));
  const cost = Math.max(0, (cacheWrite || input) - cacheRead) * rewritten;

  return cacheRead * saved * left > 1.6 * cost ? folds : [];
}
