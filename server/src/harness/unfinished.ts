import type { AssistantMessage } from '@earendil-works/pi-ai';

import { type Entry, isAssistant, isSilent, type Notice, toolCalls } from './entries.ts';
import { failureMessage } from './failures.ts';
import type { Failure } from './inputs.ts';

// A model sometimes stops in the middle of its work: at its output limit, or after only thinking. It is asked to go on,
// so that a run never ends as done with the work half done.

const SOURCE = 'unfinished';
// How often in a row the model is asked to go on.
const MOST = 2;

const CUT = 'Your last answer was cut off at the output limit. Go on from where it stopped, in smaller steps.';
const SILENT =
  'Your last answer had no text and called no tool. Go on with the task. If it is done, say in short what you did.';

export const UNFINISHED: Failure = { code: 'unfinished', message: failureMessage('unfinished') };

/** What to tell the model of an answer that can't be its last word. Undefined for any other. */
function gap(message: AssistantMessage): string | undefined {
  if (toolCalls(message).length > 0) return undefined;
  if (message.stopReason === 'length') return CUT;

  return isSilent(message) ? SILENT : undefined;
}

/** Whether the run has nothing to answer but news, and the model has done nothing about it yet. */
function isNews(entries: readonly Entry[]): boolean {
  const said = entries.flatMap((entry) => (entry.kind === 'user' ? [entry.user.from.kind] : []));

  return said.every((kind) => kind === 'report' || kind === 'command') && !entries.some(isAssistant);
}

/** How often in a row the model was asked to go on, and sent nothing better since. */
function asked(entries: readonly Entry[]): number {
  const whole = entries.findLastIndex(
    (entry) => entry.kind === 'user' || (isAssistant(entry) && gap(entry.message) === undefined),
  );

  return entries.slice(whole + 1).filter((entry) => entry.kind === 'notice' && entry.notice.source === SOURCE).length;
}

/**
 * How the run goes on after an answer: with a notice that asks the model for more, or not at all, because it was asked
 * often enough. Undefined for an answer that is whole, and for a silent one to news that asks for none: a subagent's
 * report or a command's end. `entries` are the run's until then.
 */
export function goOn(message: AssistantMessage, entries: () => readonly Entry[]): Notice | 'give up' | undefined {
  const text = gap(message);

  if (text === undefined) return undefined;
  const run = entries();

  if (text === SILENT && isNews(run)) return undefined;

  return asked(run) < MOST ? { text, source: SOURCE } : 'give up';
}
