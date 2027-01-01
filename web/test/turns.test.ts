import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Entry, Snapshot, ToolActivity } from '@cloud-swe/protocol';

import { queuedIn } from '../src/chat/pending.ts';
import { countLines, lasted, summaryOf, viewOf } from '../src/chat/steps.ts';
import { type Item, itemsIn } from '../src/chat/turns.ts';

type Outcome = { kind: string; output?: string | null; message?: string; reason?: string };

const DONE: Outcome = { kind: 'succeeded', output: '' };
let entry = 0;
let call = 0;

/** Ten seconds after the one before. */
const at = (count: number) => new Date(Date.UTC(2026, 0, 1) + count * 10_000).toISOString();
const fields = () => ({ id: String(++entry), createdAt: at(entry) });

const user = (text: string, from: object = { kind: 'person' }) => ({
  ...fields(),
  kind: 'message',
  role: 'user',
  status: 'committed',
  from,
  sent: { operationId: `sent ${text}`, steered: false },
  content: [{ kind: 'text', text }],
});

const says = (text: string, status = 'committed') => ({
  ...fields(),
  kind: 'message',
  role: 'assistant',
  status,
  content: [{ kind: 'text', text }],
});

const activity = (name: string, args: object = {}, outcome = DONE, more: object = {}) =>
  ({
    toolCallId: `call ${++call}`,
    name,
    arguments: args,
    outcome,
    images: [],
    ...more,
  }) as unknown as ToolActivity;

const tool = (...given: Parameters<typeof activity>) => ({ ...fields(), kind: 'tool', ...activity(...given) });
const bash = (command: string) => tool('bash', { command }, DONE, { structuredOutput: { exitCode: 0 } });

type Chat = { run?: string; live?: object; tools?: ToolActivity[]; pending?: object[]; compacting?: boolean };

const chat = (
  entries: object[],
  { run = 'completed', live, tools = [], pending = [], compacting = false }: Chat = {},
) =>
  ({
    session: { run: { kind: run }, compacting, pending, updatedAt: at(0) },
    history: { entries: entries as Entry[], nextCursor: null },
    live: { message: live ?? null, tools, toolsTruncated: false },
  }) as unknown as Snapshot;

/** Each item in a word or a few, with what it holds in brackets. */
function brief(items: readonly Item[]): string[] {
  return items.map((item) => {
    switch (item.kind) {
      case 'said':
      case 'text':
        return `${item.kind} ${item.text}`;
      case 'step':
        return item.step.kind === 'tool' ? item.step.tool.name : 'thought';
      case 'steps':
        return `steps (${item.steps.length})`;
      case 'work':
        return `${item.isStopped ? 'stopped' : 'worked'} ${lasted(item.ms)}${item.isOpenFirst ? ' open' : ''} (${brief(item.items).join(', ')})`;
      case 'page':
        return `page ${item.title}`;
      case 'news':
        return `news ${item.from.kind}`;
      case 'compaction':
        return 'compaction';
    }
  });
}

const shown = (...given: Parameters<typeof chat>) => brief(itemsIn(chat(...given), []));

test('an answer stands below all the work that led to it', () => {
  const entries = [
    user('go'),
    says('I look'),
    bash('a'),
    bash('b'),
    bash('c'),
    says('I fix'),
    bash('d'),
    says('Fixed'),
  ];
  assert.deepEqual(shown(entries), [
    'said go',
    'worked 1m 10s (text I look, steps (3), text I fix, bash)',
    'text Fixed',
  ]);
});

test('while it works nothing is folded but what is done, and what runs stands by itself', () => {
  const entries = [user('go'), says('I look'), bash('a'), bash('b'), bash('c')];
  const tools = [activity('bash', { command: 'd' }, { kind: 'running' })];
  assert.deepEqual(shown(entries, { run: 'running', tools }), ['said go', 'text I look', 'steps (3)', 'bash']);
});

test('a question, a steer and a report each begin a turn, and close the one before', () => {
  const entries = [
    user('go'),
    bash('a'),
    user('also this'),
    bash('b'),
    says('Two ways'),
    tool('ask_user_question'),
    user('', { kind: 'question', question: {} }),
    bash('c'),
    says('Done'),
  ];
  assert.deepEqual(shown(entries), [
    'said go',
    'worked 10s (bash)',
    'said also this',
    'worked 30s (bash)',
    'text Two ways',
    'news question',
    'worked 20s (bash)',
    'text Done',
  ]);
});

test('a page is never folded away', () => {
  const page = tool('show_html', { title: 'Chart' }, DONE, { details: { pageId: 'p' } });
  const entries = [user('go'), bash('a'), page, bash('b'), says('See'), page, says('Well')];
  assert.deepEqual(shown(entries), [
    'said go',
    'worked 40s (bash, bash)',
    'page Chart',
    'text See',
    'page Chart',
    'text Well',
  ]);
});

test('an answer that was stopped says so, also when nothing led to it', () => {
  assert.deepEqual(shown([user('go'), says('Half a', 'interrupted')], { run: 'cancelled' }), [
    'said go',
    'stopped 10s ()',
    'text Half a',
  ]);
});

test('work that was stopped is open until something follows it', () => {
  const stopped = [user('go'), bash('a'), says('Half a', 'interrupted')];
  assert.deepEqual(shown(stopped, { run: 'cancelled' }), ['said go', 'stopped 20s open (bash)', 'text Half a']);
  assert.deepEqual(shown([...stopped, user('on')]), ['said go', 'stopped 20s (bash)', 'text Half a', 'said on']);
});

test('a message that is being written keeps its key once it is an entry', () => {
  const answer = says('Almost');
  const live = { createdAt: answer.createdAt, content: answer.content };
  const keyOf = (snapshot: Snapshot) => itemsIn(snapshot, []).at(-1)?.key;
  assert.equal(keyOf(chat([user('go')], { run: 'running', live })), keyOf(chat([user('go'), answer])));
});

test('what was sent shows at once and once, and what waits for its turn is apart', () => {
  const message = (text: string, mode: string, status = 'queued') => ({
    operationId: `sent ${text}`,
    mode,
    status,
    text,
    attachments: [],
    from: { kind: 'person' },
  });
  const pending = [message('go', 'steer', 'running'), message('now', 'steer'), message('later', 'followUp')];
  const snapshot = chat([user('go')], { run: 'running', pending });
  assert.deepEqual(brief(itemsIn(snapshot, [])), ['said go', 'said now']);
  assert.deepEqual(
    queuedIn(snapshot, []).map(({ text }) => text),
    ['later'],
  );

  // On its way, before and after the server says that it has it.
  const out = (text: string, mode: 'start' | 'steer' | 'followUp') => ({
    operationId: `sent ${text}`,
    mode,
    text,
    files: [],
    isLate: false,
  });
  const outgoing = [out('now', 'steer'), out('also', 'steer'), out('later', 'followUp'), out('last', 'followUp')];
  assert.deepEqual(brief(itemsIn(snapshot, outgoing)), ['said go', 'said now', 'said also']);
  assert.deepEqual(
    queuedIn(snapshot, outgoing).map(({ text }) => text),
    ['later', 'last'],
  );

  // Only what was sent into work that goes on waits to be read.
  const steers = (items: readonly Item[]) => items.map((item) => (item.kind === 'said' ? item.steer : item.kind));
  assert.deepEqual(steers(itemsIn(snapshot, outgoing)), [undefined, 'unread', 'unread']);
  assert.deepEqual(steers(itemsIn(chat([], { pending: [message('go', 'steer')] }), [])), [undefined]);
  assert.deepEqual(steers(itemsIn(chat([]), [out('go', 'start')])), [undefined]);
  const read = { ...user('now'), sent: { operationId: 'sent now', steered: true } };
  assert.deepEqual(steers(itemsIn(chat([user('go'), read], { run: 'running' }), [])), [undefined, 'read']);
});

test('work for a message that is not in the transcript yet leaves the turn before it folded', () => {
  const pending = [
    { operationId: 'sent b', mode: 'steer', status: 'running', text: 'b', attachments: [], from: { kind: 'person' } },
  ];
  const before = [user('a'), bash('x'), says('Done')];
  const folded = brief(itemsIn(chat(before), []));
  assert.deepEqual(brief(itemsIn(chat(before, { run: 'running', pending }), [])), [...folded, 'said b']);
});

test('a step says what was done, and how it went when that is not plain', () => {
  const said = (...given: Parameters<typeof activity>) => {
    const { verb, detail, end, hasFailed } = viewOf(activity(...given));

    return [verb, detail, end, hasFailed].filter(Boolean).join(' | ');
  };
  assert.equal(said('bash', { command: 'bun\n  test' }, { kind: 'running' }), 'Running | bun test');
  assert.equal(
    said('bash', { command: 'x' }, { kind: 'failed', message: 'No' }, { structuredOutput: { exitCode: 2 } }),
    'Ran | x | Exit code 2 | true',
  );
  assert.equal(
    said('edit', { path: 'a.ts' }, { kind: 'failed', message: 'It was not found. Read it again.' }),
    'Tried to change | a.ts | It was not found | true',
  );
  assert.equal(
    said('tool_call', { server: 'linear-server', tool: 'createIssue', arguments: {} }),
    'Used Linear | Create issue',
  );
  assert.equal(said('bash', { command: 'dev', background: true }), 'Started | dev | Runs in the background');
});

test('a sentence counts files once, and names three things at most', () => {
  const views = (...names: [string, object][]) => names.map(([name, args]) => viewOf(activity(name, args)));
  const read = (path: string): [string, object] => ['read', { path }];
  const run: [string, object] = ['bash', { command: 'x' }];
  assert.equal(summaryOf([]), 'Thought');
  assert.equal(summaryOf(views(read('a'), read('b'), read('a'), run)), 'Read 2 files and ran a command');
  assert.equal(
    summaryOf(views(read('a'), ['web_search', {}], ['edit', { path: 'a' }], run, run, ['skill', {}])),
    'Changed a file, ran 2 commands and did 3 other things',
  );
});

test('lines of a change are counted without the names of the file', () => {
  const patch = '--- a.ts\n+++ a.ts\n@@ -1,2 +1,3 @@\n one\n-two\n+2\n+three\n';
  assert.deepEqual(countLines(patch), { added: 2, removed: 1 });
  assert.deepEqual([41_000, 80_000, 120_000, 3_660_000].map(lasted), ['41s', '1m 20s', '2m', '1h 1m']);
});

test('what is done stays the same object while more comes in, so that it is not drawn again', () => {
  const before = [
    user('a'),
    bash('one'),
    says('first'),
    user('b'),
    bash('two'),
    says('so'),
    bash('3'),
    bash('4'),
    bash('5'),
  ];
  const live = (text: string) => ({ createdAt: at(900), content: [{ kind: 'text', text }] });
  const now = itemsIn(chat(before, { run: 'running', live: live('It') }), []);
  const changed = (next: readonly Item[]) => next.filter((item) => !now.includes(item)).map(({ kind }) => kind);

  // Another word.
  assert.deepEqual(changed(itemsIn(chat(before, { run: 'running', live: live('It is') }), [])), ['text']);
  // A step that is done.
  assert.deepEqual(changed(itemsIn(chat([...before, bash('6')], { run: 'running', live: live('It') }), [])), [
    'steps',
    'text',
  ]);
});
