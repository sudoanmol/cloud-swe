import type { AssistantMessage } from '@earendil-works/pi-ai';

import { type Entry, isAssistant, isSilent, type Notice, toolCalls } from './entries.ts';
import { failureMessage } from './failures.ts';
import type { Failure } from './inputs.ts';
import { isNews } from './said.ts';

// A model sometimes stops in the middle of its work: at its output limit, or after only thinking. It is asked to go on,
// so that a run never ends as done with the work half done.

const SOURCE = 'unfinished';
// How often in a row the model is asked to go on.
const MOST = 2;

const CUT = 'Your last answer was cut off at the output limit. Go on from where it stopped, in smaller steps.';
const SILENT =
  'Your last answer had no text and called no tool. Go on with the task. If it is done, say in short what you did.';

export const UNFINISHED: Failure = { code: 'unfinished', message: failureMessage('unfinished') };

const isNotice = (entry: Entry) => entry.kind === 'notice' && entry.notice.source === SOURCE;

/** What to tell the model of an answer that can't be its last word. Undefined for any other. */
function gap(message: AssistantMessage): string | undefined {
  if (message.stopReason === 'length') return CUT;

  return toolCalls(message).length === 0 && isSilent(message) ? SILENT : undefined;
}

/** Whether the run has nothing to answer but news, and the model has done nothing about it yet. */
const hasOnlyNews = (entries: readonly Entry[]): boolean =>
  !entries.some((entry) => isAssistant(entry) || (entry.kind === 'user' && !isNews(entry.user)));

/** Whether an answer was cut off with calls in it. None of them ran, and their results tell the model why. */
const isCutCall = (message: AssistantMessage) => message.stopReason === 'length' && toolCalls(message).length > 0;

/** How often in a row the model was asked to go on, by a notice or by such results, and sent nothing better since. */
function asked(entries: readonly Entry[]): number {
  const whole = entries.findLastIndex(
    (entry) => entry.kind === 'user' || (isAssistant(entry) && gap(entry.message) === undefined),
  );

  return entries.slice(whole + 1).filter((entry) => (isAssistant(entry) ? isCutCall(entry.message) : isNotice(entry)))
    .length;
}

/**
 * How the run goes on after an answer: with a notice that asks the model for more, or not at all, because it was asked
 * often enough. Undefined when it needs no notice: the answer is whole, the results of its calls say what is wrong, or it
 * is silent about news that asks for no answer: a subagent's report or a command's end. A chat that `owesReport` may not
 * be silent, because its last answer is the report. `run` gives the run's entries until then.
 */
export function goOn(
  message: AssistantMessage,
  { run, owesReport }: { run: () => readonly Entry[]; owesReport: boolean },
): Notice | 'give up' | undefined {
  const text = gap(message);

  if (text === undefined) return undefined;
  const entries = run();

  if (text === SILENT && !owesReport && hasOnlyNews(entries)) return undefined;
  if (asked(entries) >= MOST) return 'give up';

  return isCutCall(message) ? undefined : { text, source: SOURCE };
}
