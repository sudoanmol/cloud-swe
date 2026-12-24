import type { Message } from '@earendil-works/pi-ai';
import { calculateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';

import {
  callKey,
  type Entry,
  isAssistant,
  isRepeatable,
  isResult,
  modelMessage,
  type ResultEntry,
  resultMessage,
  toolCalls,
} from './entries.ts';
import { repeats } from './fold.ts';

// A summary keeps the newest messages as they are, up to about this many tokens.
const KEEP_RECENT_TOKENS = 20_000;

// Kept free of the model's context window for its next answer, and for what an estimate gets wrong.
export const RESERVE_TOKENS = 16_384;

/**
 * The smallest conversation a compaction by hand accepts. Below twice what a summary keeps, it would replace less than
 * it keeps, and below once nothing at all.
 */
const MIN_COMPACT_TOKENS = 2 * KEEP_RECENT_TOKENS;
const NO_RESULT = 'Tool result unavailable: history ends before this call completed.';

/**
 * The entries as messages to the model. Providers want each answer followed by a result for every call it made. With
 * `hasPointers` a result that repeats an earlier one only points to it.
 */
export function modelMessages(entries: readonly Entry[], hasPointers = false): Message[] {
  const repeated = hasPointers ? repeats(entries) : new Map<number, number>();

  const shown = (entry: ResultEntry): ResultEntry =>
    repeated.has(entry.id)
      ? { ...entry, folded: `[The same as what your identical ${entry.result.toolName} call returned.]` }
      : entry;

  const results = new Map(entries.filter(isResult).map((entry) => [callKey(entry.call), shown(entry)]));

  return entries.flatMap((entry) => {
    const message = isResult(entry) ? undefined : modelMessage(entry);

    if (!message) return [];
    if (!isAssistant(entry)) return [message];

    const answers = toolCalls(entry.message).map(({ id, name }) =>
      resultMessage(
        results.get(callKey({ entryId: entry.id, callId: id })) ?? {
          call: { entryId: entry.id, callId: id },
          result: { toolName: name, content: [{ type: 'text', text: NO_RESULT }], isError: true, diagnostics: [] },
          createdAt: entry.createdAt,
        },
      ),
    );

    return [message, ...answers];
  });
}

const estimate = (entry: Entry): number => {
  const message = modelMessage(entry);

  return message ? estimateMessageTokens(message) : 0;
};

const estimateAll = (entries: readonly Entry[]) => entries.reduce((tokens, entry) => tokens + estimate(entry), 0);

/**
 * How large a request over the context is: what the provider counted for the newest answer since the last summary, and
 * an estimate of what came after it. It counts no answer from before `foldedAt`, when the context was still longer.
 */
export function contextTokens(entries: readonly Entry[], foldedAt = 0): number {
  const [head] = entries;
  const since = Math.max(foldedAt, head?.kind === 'compaction' ? head.id : 0);

  const measured = entries.findLastIndex(
    (entry) => isAssistant(entry) && entry.id > since && calculateContextTokens(entry.message.usage) > 0,
  );

  const answer = entries[measured];
  const counted = answer && isAssistant(answer) ? calculateContextTokens(answer.message.usage) : 0;

  return counted + estimateAll(entries.slice(measured + 1));
}

/** How many tokens the conversation takes for each one we estimate: more than one for code, or for some languages. */
export const density = (entries: readonly Entry[]) =>
  Math.max(1, contextTokens(entries) / Math.max(1, estimateAll(entries)));

/** Whether what a model keeps may start at an entry: never between an answer's calls and their results. */
function mayStart(entries: readonly Entry[], index: number): boolean {
  const entry = entries[index];

  if (!entry || isResult(entry) || !modelMessage(entry)) return false;
  if (isAssistant(entry)) return true;

  const calling = entries.slice(0, index).findLast(isAssistant)?.id;
  const next = entries.findIndex((later, at) => at > index && isAssistant(later));

  return !entries
    .slice(index, next === -1 ? undefined : next)
    .some((later) => isResult(later) && later.call.entryId === calling);
}

/** Which entry is the first that a summary keeps, by its place in the context. Undefined when there is nothing to cut. */
export function selectCut(entries: readonly Entry[]): number | undefined {
  // An earlier summary is always part of the next one.
  const start = entries[0]?.kind === 'compaction' ? 1 : 0;
  let kept = 0;

  const index = entries.findLastIndex((entry, at) => {
    if (at >= start) kept += estimate(entry);

    return kept >= KEEP_RECENT_TOKENS;
  });

  if (index === -1) return undefined;
  const allowed = entries.flatMap((_, at) => (at >= start && mayStart(entries, at) ? [at] : []));
  const cut = allowed.find((at) => at >= index) ?? allowed.at(-1);

  return cut !== undefined && entries.slice(start, cut).some((entry) => !isRepeatable(entry) && modelMessage(entry))
    ? cut
    : undefined;
}

/** Whether a summary by hand would make the context noticeably smaller. */
export const worthCompacting = (entries: readonly Entry[]) =>
  estimateAll(entries) >= MIN_COMPACT_TOKENS && selectCut(entries) !== undefined;
