// The transcript as it is shown: what was said, with the work in between put together. Pure, so a test can hold it to
// what docs/decisions.md says about folding.

import type { Entry, LiveState, Snapshot, ToolActivity } from '@cloud-swe/protocol';

import { type File, heldIn, isBusy, isQueued, type Outgoing, readIn } from './pending.ts';
import { pageOf, viewOf } from './steps.ts';

type Message = Extract<Entry, { kind: 'message' }>;
type From = NonNullable<Message['from']>;
/** Something the agent did on its way: a call of a tool, or a thought. */
export type Step =
  | { kind: 'thought'; key: string; text: string; isLive: boolean }
  /** `since`: about when a running call began. */
  | { kind: 'tool'; key: string; tool: ToolActivity; since: string };

/** What was said to the agent. */
export type Said = {
  kind: 'said';
  key: string;
  text: string;
  files: readonly File[];
  /** The chat whose agent said it, when it wasn't the person. */
  from: Extract<From, { kind: 'task' | 'message' }> | undefined;
  /** Set when it was sent into work that went on, by whether the agent has read it. */
  steer?: 'unread' | 'read';
};

export type Item =
  | Said
  /** What reached the agent without anybody writing it: an answer, a report, the end of a command. */
  | { kind: 'news'; key: string; from: Exclude<From, { kind: 'person' | 'task' | 'message' }>; text: string }
  | { kind: 'compaction'; key: string }
  | { kind: 'text'; key: string; text: string; isLive: boolean }
  | { kind: 'page'; key: string; id: string; title: string }
  | { kind: 'step'; key: string; step: Step }
  | { kind: 'steps'; key: string; steps: readonly Step[] }
  /** All of the work that led to an answer. None did when the answer itself was stopped. */
  | { kind: 'work'; key: string; items: readonly Item[]; ms: number; isStopped: boolean; isOpenFirst: boolean };

/** A turn: what started it, and what came of it. */
type Turn = { head: Item[]; parts: Part[]; from: string; to: string; isStopped: boolean };
type Part = Extract<Item, { kind: 'text' | 'page' }> | { kind: 'loose'; step: Step };

/** Calls that the person sees as the request itself, beside what they write. */
const ASKS = new Set(['ask_user_question', 'request_network_secret']);

const isShown = (tool: ToolActivity) => !(ASKS.has(tool.name) && !viewOf(tool).hasFailed);

function saidOf(key: string, from: From, text: string, files: readonly File[], steer?: Said['steer']): Item {
  switch (from.kind) {
    case 'person':
      return { kind: 'said', key, text, files, from: undefined, ...(steer && { steer }) };
    case 'task':
    case 'message':
      return { kind: 'said', key, text, files, from };
    case 'question':
    case 'secret_request':
    case 'report':
    case 'command':
      return { kind: 'news', key, from, text };
  }
}

const textIn = (content: Message['content']) =>
  content.flatMap((block) => (block.kind === 'text' ? [block.text] : [])).join('\n\n');

const filesIn = (content: Message['content']) =>
  content.flatMap((block) => (block.kind === 'attachment' ? [block.attachment] : []));

function partOfTool(tool: ToolActivity, key: string, since: string): Part[] {
  const id = pageOf(tool);
  const title = tool.arguments?.title;
  if (id !== undefined) return [{ kind: 'page', key, id, title: typeof title === 'string' ? title : 'Page' }];

  return isShown(tool) ? [{ kind: 'loose', step: { kind: 'tool', key, tool, since } }] : [];
}

/** The texts and thoughts of an answer. Its calls come after it, each by itself. A message keeps its time once it is an entry, so it also keeps its key. */
function partsOfAnswer({ createdAt, content }: Pick<Message, 'createdAt' | 'content'>, isLive: boolean): Part[] {
  const last = content.length - 1;

  return content.flatMap((block, index): Part[] => {
    const key = `${createdAt} ${index}`;
    const isGrowing = isLive && index === last;

    if (block.kind === 'text' && block.text.trim() !== '')
      return [{ kind: 'text', key, text: block.text, isLive: isGrowing }];

    // A thought that the provider keeps to itself has no words. It only shows while nothing else does.
    if (block.kind === 'reasoning' && (block.text.trim() !== '' || isGrowing))
      return [{ kind: 'loose', step: { kind: 'thought', key, text: block.text.trim(), isLive: isGrowing } }];

    return [];
  });
}

function liveParts(live: LiveState, done: ReadonlySet<string>, since: string): Part[] {
  return [
    ...(live.message ? partsOfAnswer(live.message, true) : []),
    ...live.tools.flatMap((tool) =>
      done.has(tool.toolCallId) ? [] : partOfTool(tool, tool.toolCallId, live.message?.createdAt ?? since),
    ),
  ];
}

const MOST_LOOSE = 2;
const isRunning = (step: Step) => (step.kind === 'tool' ? viewOf(step.tool).isRunning : step.isLive);

/** Steps that follow each other as one row that opens, unless they are few. What still runs stands by itself below. */
function gathered(steps: readonly Step[]): Item[] {
  const done = steps.filter((step) => !isRunning(step));
  const single = (step: Step): Item => ({ kind: 'step', key: step.key, step });
  const [first] = done;

  return [
    ...(first && done.length > MOST_LOOSE
      ? [{ kind: 'steps', key: `steps ${first.key}`, steps: done } satisfies Item]
      : done.map(single)),
    ...steps.filter(isRunning).map(single),
  ];
}

function itemsOf(parts: readonly Part[]): Item[] {
  const items: Item[] = [];
  let steps: Step[] = [];

  const close = () => {
    items.push(...gathered(steps));
    steps = [];
  };

  for (const part of parts) {
    if (part.kind === 'loose') {
      steps.push(part.step);
    } else {
      close();
      items.push(part);
    }
  }

  close();

  return items;
}

/** A turn that is over: its work in one row, and below it what it came to. */
function folded({ parts, from, to, isStopped }: Turn, isLast: boolean): Item[] {
  const lastStep = parts.findLastIndex(({ kind }) => kind === 'loose');
  const work = parts.slice(0, lastStep + 1);
  const rest = parts.slice(lastStep + 1);
  const first = itemsOf(work)[0] ?? (isStopped ? itemsOf(rest)[0] : undefined);
  if (!first) return itemsOf(rest);

  const row: Item = {
    kind: 'work',
    key: `work ${first.key}`,
    // A page was made to be seen.
    items: itemsOf(work.filter(({ kind }) => kind !== 'page')),
    ms: Date.parse(to) - Date.parse(from),
    isStopped,
    // With nothing below it, the work is all there is to see.
    isOpenFirst: isLast && work.length > 0 && (isStopped || !rest.some(({ kind }) => kind === 'text')),
  };

  return [row, ...work.flatMap((part) => (part.kind === 'page' ? [part] : [])), ...itemsOf(rest)];
}

function turnsOf(entries: readonly Entry[]): Turn[] {
  const turns: Turn[] = [];

  const current = (at: string) => {
    const held = turns.at(-1) ?? { head: [], parts: [], from: at, to: at, isStopped: false };
    if (turns.length === 0) turns.push(held);
    held.to = at;

    return held;
  };

  let asked = '';

  for (const entry of entries) {
    const { id, createdAt } = entry;

    if (entry.kind === 'message' && entry.role === 'user') {
      const { from = { kind: 'person' }, sent, content } = entry;
      const steer = sent?.steered ? 'read' : undefined;
      const item = saidOf(sent?.operationId ?? id, from, textIn(content), filesIn(content), steer);
      const last = turns.at(-1);
      // Several that came together are one turn's.
      if (last && last.parts.length === 0) last.head.push(item);
      else turns.push({ head: [item], parts: [], from: createdAt, to: createdAt, isStopped: false });
    } else if (entry.kind === 'message') {
      const turn = current(createdAt);
      asked = createdAt;
      turn.parts.push(...partsOfAnswer(entry, false));
      turn.isStopped = entry.status === 'interrupted';
    } else if (entry.kind === 'tool') {
      const turn = current(createdAt);
      turn.parts.push(...partOfTool(entry, entry.toolCallId, asked || createdAt));
      turn.isStopped = entry.outcome.kind === 'interrupted';
    } else if (entry.kind === 'compaction') {
      turns.push({
        head: [{ kind: 'compaction', key: id }],
        parts: [],
        from: createdAt,
        to: createdAt,
        isStopped: false,
      });
    }
  }

  return turns;
}

/** Messages that the agent hasn't read yet, but for those that wait for their turn (`queuedIn`). */
function unread(snapshot: Snapshot, outgoing: readonly Outgoing[]): Item[] {
  const read = readIn(snapshot);
  const held = heldIn(snapshot);
  const isJoining = isBusy(snapshot.session);

  return [
    ...snapshot.session.pending
      .filter((message) => message.from.kind === 'person' && !isQueued(message) && !read.has(message.operationId))
      .map(({ operationId, from, text, attachments, status }) =>
        saidOf(operationId, from, text, attachments, isJoining && status === 'queued' ? 'unread' : undefined),
      ),
    ...outgoing
      .filter(({ operationId, mode }) => mode !== 'followUp' && !held.has(operationId))
      .map(({ operationId, mode, text, files }) =>
        saidOf(operationId, { kind: 'person' }, text, files, mode === 'steer' ? 'unread' : undefined),
      ),
  ];
}

/** When the work that goes on now began, as far as the transcript held says. */
export function busySince({ history }: Snapshot) {
  const begun = history.entries.findLast((entry) => entry.kind === 'message' && entry.role === 'user');

  return begun?.createdAt ?? history.entries[0]?.createdAt;
}

// While an answer comes in, all but the last turn stay as they are: the same objects, so that nothing of them is drawn again.
const turnsHeld = new WeakMap<readonly Entry[], readonly Turn[]>();
const foldedHeld = new WeakMap<Turn, readonly Item[]>();

function keptIn<K extends object, V>(held: WeakMap<K, V>, key: K, make: () => V): V {
  const value = held.get(key) ?? make();
  held.set(key, value);

  return value;
}

/** All that the transcript shows, oldest first. */
export function itemsIn(snapshot: Snapshot, outgoing: readonly Outgoing[]): Item[] {
  const { session, history, live } = snapshot;
  const { entries } = history;
  const turns = keptIn(turnsHeld, entries, () => turnsOf(entries));
  const done = new Set(entries.flatMap((entry) => (entry.kind === 'tool' ? [entry.toolCallId] : [])));
  const now = liveParts(live, done, entries.findLast(({ kind }) => kind === 'message')?.createdAt ?? session.updatedAt);
  const read = readIn(snapshot);
  // The work that goes on can be for a message that isn't in the transcript yet.
  const isNew = session.pending.some(({ status, operationId }) => status === 'running' && !read.has(operationId));
  const isOpen = now.length > 0 || (isBusy(session) && !isNew);

  const shown = turns.flatMap((turn, index) => {
    const isLast = index === turns.length - 1;
    if (!isLast) return [...turn.head, ...keptIn(foldedHeld, turn, () => folded(turn, false))];

    return [...turn.head, ...(isOpen ? itemsOf([...turn.parts, ...now]) : folded(turn, true))];
  });

  return [...shown, ...(turns.length === 0 ? itemsOf(now) : []), ...unread(snapshot, outgoing)];
}
