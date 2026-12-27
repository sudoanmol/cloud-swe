import { type Entry, isAssistant, type Notice } from '../harness/entries.ts';
import { named } from '../harness/said.ts';
import { SessionStore } from '../harness/session-store.ts';
import { lastAsked, subagents } from '../harness/threads.ts';
import { through } from '../harness/tool-call.ts';
import { cutText } from '../lib/text.ts';
import { backgroundCommandView, describe, listOpenBackground } from './background-store.ts';

// A summary may not say what still runs, or name it without the ID that reads and stops it.

const SOURCE = 'running';

// How much is shown of a command and of a task, which only have to be known again.
const SHOWN_CHARS = 200;

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();

  return line.length > SHOWN_CHARS ? `${cutText(line, SHOWN_CHARS)}…` : line;
};

/**
 * What goes on in the background, said once, right after a summary. Not later in the chat, where the agent has seen for
 * itself what it started.
 */
export function stillRunningDue(store: SessionStore, context: readonly Entry[]): Notice[] {
  const [summary] = context;

  if (summary?.kind !== 'compaction') return [];

  const isTold = context.some(
    (entry) =>
      entry.id > summary.id && (isAssistant(entry) || (entry.kind === 'notice' && entry.notice.source === SOURCE)),
  );

  if (isTold) return [];

  const commands = listOpenBackground(store).map((row) => {
    const { id, startedAt } = row;
    const wakes = row.wakeAt === null ? '' : ' You are woken when it ends.';

    return `- Background command ${id}, ${describe(backgroundCommandView(row))} since ${startedAt}: ${oneLine(row.command)}\n  Read it with ${through('bash_output', { id })}, stop it with ${through('bash_stop', { id })}.${wakes}`;
  });

  const working = subagents(store.db, store.id)
    .filter(({ owesReport }) => owesReport)
    .map(({ id }) => {
      const { title } = new SessionStore(store.db, id).requireSession();

      return `- Subagent ${named(id, title)}, at work. It was last asked: ${oneLine(lastAsked(store.db, store.id, id))}\n  Its report comes to you by itself. To look in between, use ${through('task_status', { session: id })}.`;
    });

  if (commands.length + working.length === 0) return [];

  return [
    {
      source: SOURCE,
      text: `When the conversation was compacted, this was still going on:\n${[...commands, ...working].join('\n')}`,
    },
  ];
}
