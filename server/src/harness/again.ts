import type { ToolCall } from '@earendil-works/pi-ai';

import type { Env } from '../env.ts';
import { callKey, type Diagnostic, type Entry, isResult, type ToolResult } from './entries.ts';
import { callsOf, textOf } from './fold.ts';

// What the model is told of a call it has made before.

const NUDGE_AT = 3;

const sameCall = (one: ToolCall, other: ToolCall) =>
  one.name === other.name && JSON.stringify(one.arguments) === JSON.stringify(other.arguments);

/** The model repeats a call that fails the same way each time, with nothing else in between. */
function nudge(earlier: readonly { asked: ToolCall; result: ToolResult }[], asked: ToolCall, result: ToolResult) {
  if (!result.isError) return [];

  const others = earlier.findLastIndex(
    (call) => !sameCall(call.asked, asked) || !call.result.isError || textOf(call.result) !== textOf(result),
  );

  const times = earlier.length - others;

  if (times < NUDGE_AT) return [];

  return [
    `This exact call has now failed ${times} times in a row. Repeating it won't help: find out why, or try another way.`,
  ];
}

const FAILURE = /\b(error|fail(ed|ure)?|fatal|panic(ked)?|exception|not ok)\b|^\s*[✗✕×]/i;
// A total, such as "3 failed" or "Found 2 errors": it changes with every failure.
const TOTAL = /\b\d+ (\w+ )?(errors?|fail(ed|ures?|ing)?)\b|\b(errors?|fail(ed|ures?)?): *\d+/i;

/** An output's lines that name a failure, without what changes from run to run: colours, times and line numbers. */
const failures = (result: ToolResult) =>
  new Set(
    Bun.stripANSI(textOf(result))
      .split('\n')
      .filter((line) => FAILURE.test(line) && !TOTAL.test(line))
      .map((line) =>
        line
          .replace(/\(?\b\d+(\.\d+)?\s?m?s\b\)?/g, '')
          .replace(/[:(]\d+([:,]\d+)?\)?/g, ':')
          .trim(),
      ),
  );

/** Whether a command ended by itself and all it printed is there: only then do its failure lines say how it went. */
const isWhole = ({ isError, diagnostics }: ToolResult) =>
  (!isError || diagnostics.some(({ code }) => code === 'exit_code')) &&
  diagnostics.every(({ code }) => code !== 'truncated');

/** Whether a build or a test run went better than the time before. */
function delta(earlier: readonly { asked: ToolCall; result: ToolResult }[], asked: ToolCall, result: ToolResult) {
  const last = earlier.findLast((call) => sameCall(call.asked, asked))?.result;

  if (asked.name !== 'bash' || !last || !isWhole(last) || !isWhole(result)) return [];
  const [before, now] = [failures(last), failures(result)];

  if (before.size + now.size === 0) return [];
  const counts = [now.difference(before).size, before.difference(now).size, now.intersection(before).size];

  return [
    `Failure lines since the last run of this command: ${counts[0]} new, ${counts[1]} gone, ${counts[2]} the same.`,
  ];
}

/** What to tell the model of a call's result, given what it did before. */
export function notesOn(
  ideas: Env['HARNESS_TRY'],
  context: readonly Entry[],
  asked: ToolCall,
  result: ToolResult,
): Diagnostic[] {
  const calls = callsOf(context);

  const earlier = context.filter(isResult).flatMap((entry) => {
    const call = calls.get(callKey(entry.call));

    return call ? [{ asked: call, result: entry.result }] : [];
  });

  return [
    ...(ideas.includes('nudge') ? nudge(earlier, asked, result) : []),
    ...(ideas.includes('delta') ? delta(earlier, asked, result) : []),
  ].map((message) => ({ severity: 'info', message }));
}
