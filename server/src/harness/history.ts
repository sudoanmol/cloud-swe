import type { MessageFrom } from '@cloud-swe/protocol';

import { redactSecrets } from '../lib/redact.ts';
import { cutText } from '../lib/text.ts';
import { type Entry, messageText, resultMessage, toolCalls } from './entries.ts';
import { asRead } from './said.ts';
import type { Transcript } from './store.ts';

// What an agent reads of a chat's history with `thread_read`: messages by a search, one of them in full, or the newest.
// Its own chat's history goes back past every summary, and only there are tool results part of it.

/** What one answer holds of a message at most. The rest is read by its offset. */
const PART_CHARS = 20_000;
const MATCHES = 20;
const SNIPPET_CHARS = 240;
const NEWEST = 20;
const NEWEST_CHARS = 1000;

// Who an agent is told wrote a message. The text says more about those that aren't the user's.
const SENT = {
  person: 'user',
  question: 'user',
  secret_request: 'user',
  task: 'other session',
  message: 'other session',
  report: 'subagent',
  command: 'server',
} as const satisfies Record<MessageFrom['kind'], string>;

type Source = { transcript: Transcript; conversation: number; isOwn: boolean; secrets: string[] };

const textOf = (content: { type: string; text?: string }[]) =>
  content.flatMap(({ text }) => (text === undefined ? [] : [text])).join('\n');

/** Who wrote an entry and what, or undefined for one that this reader is not shown. */
function written(entry: Entry, isOwn: boolean): { by: string; text: string } | undefined {
  switch (entry.kind) {
    case 'user': {
      const { from } = entry.user;
      const text = asRead(entry.user);

      // What a command wrote is as much its own chat's as a tool's result.
      return { by: SENT[from.kind], text: from.kind === 'command' && !isOwn ? (text.split('\n', 1)[0] ?? '') : text };
    }
    case 'assistant': {
      const calls = toolCalls(entry.message).map(({ name, arguments: args }) => `${name}(${JSON.stringify(args)})`);

      return { by: 'assistant', text: [messageText(entry.message.content), ...calls].filter(Boolean).join('\n') };
    }
    case 'tool_result':
      return isOwn
        ? {
            by: `result of ${entry.result.toolName}`,
            text: textOf(resultMessage({ ...entry, folded: undefined }).content),
          }
        : undefined;
    case 'compaction':
      return { by: 'summary', text: entry.compaction.summary };
    case 'notice':
      return undefined;
  }
}

/** The entry's text without secrets, or undefined when there is none to show. */
function shown(entry: Entry, { isOwn, secrets }: Source) {
  const { by, text } = written(entry, isOwn) ?? {};

  return by && text
    ? { label: `#${entry.id} ${entry.createdAt} ${by}`, text: redactSecrets(text, secrets) }
    : undefined;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The newest messages that hold `query`, each with its ID and the words around it. */
export function findInHistory(source: Source, query: string): string {
  const wanted = query.toLowerCase();
  const found: string[] = [];

  for (const entry of source.transcript.entries(source.conversation, { newestFirst: true })) {
    // A summary only repeats what is in the messages.
    if (entry.kind === 'compaction') continue;
    const match = shown(entry, source);
    const at = match?.text.toLowerCase().indexOf(wanted) ?? -1;

    if (!match || at < 0) continue;
    const start = Math.max(0, at - Math.floor((SNIPPET_CHARS - wanted.length) / 2));
    found.push(`${match.label}: ${start > 0 ? '…' : ''}${oneLine(cutText(match.text, SNIPPET_CHARS, start))}…`);
    if (found.length === MATCHES) break;
  }

  if (found.length === 0) return `Nothing in this chat holds "${query}".`;

  return [...found, 'Read one in full by its number, as `entry`.'].join('\n');
}

/** One message in full, or a part of it. */
export function readEntry(source: Source, id: number, offset: number): string | undefined {
  const entry = source.transcript.entry(source.conversation, id);
  const read = entry && shown(entry, source);

  if (!read) return undefined;
  const part = cutText(read.text, PART_CHARS, offset);
  const end = offset + PART_CHARS;
  const more = end < read.text.length ? `\n[… go on with \`offset\` ${end}, of ${read.text.length} characters]` : '';

  return `${read.label}:\n${part}${more}`;
}

/** The newest messages, oldest first, and how to go further back. */
export function newestHistory(source: Source, before: number | undefined): string {
  const read: { id: number; text: string }[] = [];

  for (const entry of source.transcript.entries(source.conversation, { before, newestFirst: true })) {
    const one = shown(entry, source);

    if (!one) continue;
    const isCut = one.text.length > NEWEST_CHARS;
    read.push({ id: entry.id, text: `${one.label}:\n${cutText(one.text, NEWEST_CHARS)}${isCut ? ' […]' : ''}` });
    if (read.length === NEWEST) break;
  }

  const oldest = read.at(-1);

  if (!oldest) return 'There are no messages.';
  const back = read.length === NEWEST ? [`[Older messages: \`before\` ${oldest.id}]`] : [];

  return [...back, ...read.reverse().map(({ text }) => text)].join('\n\n');
}
