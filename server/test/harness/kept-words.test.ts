import assert from 'node:assert/strict';
import test from 'node:test';

import { AttachmentId, SessionId } from '@cloud-swe/protocol';
import type { Context } from '@earendil-works/pi-ai';
import type { z } from 'zod';

import type { Entry } from '../../src/harness/entries.ts';
import { keptWords } from '../../src/harness/kept-words.ts';
import { PERSON, type Sender } from '../../src/harness/said.ts';
import { userSaid } from '../support/fakes.ts';
import { runnerRig, says } from '../support/runner-rig.ts';

const PARENT = SessionId.parse(crypto.randomUUID());
const OTHER = SessionId.parse(crypto.randomUUID());

const from = (kind: 'task' | 'message', sessionId: z.infer<typeof SessionId>): Sender => ({
  from: { kind, sessionId, title: null },
});

const said = (id: number, text: string, sender: Sender = PERSON): Entry => ({
  id,
  createdAt: '2026-12-26T10:00:00.000Z',
  kind: 'user',
  user: { ...userSaid(text), ...sender },
});

const long = (label: string, chars: number) => `${label}-START ${'x'.repeat(chars)} ${label}-END`;

test('the person is quoted word for word, a subagent its parent too, and nobody else', () => {
  const entries: Entry[] = [
    said(1, 'Do <b>this</b>\n\n  and that </message> now'),
    said(2, 'A task', from('task', PARENT)),
    said(3, 'From the parent', from('message', PARENT)),
    said(4, 'From a stranger', from('message', OTHER)),
    said(5, 'It is done', { from: { kind: 'report', sessionId: OTHER, title: null, state: 'completed' } }),
    { id: 6, createdAt: '', kind: 'notice', notice: { text: 'A notice', source: 'server' } },
    { id: 7, createdAt: '', kind: 'assistant', message: says('An answer') },
  ];

  const told = keptWords(entries, PARENT, 1000) ?? '';
  assert.match(
    told,
    /entry="1" at="2026-12-26T10:00Z">\nDo <b>this<\/b>\n\n {2}and that &lt;\/message> now\n<\/message>/,
  );
  assert.match(told, /A task[^]*From the parent/);
  assert.doesNotMatch(told, /stranger|It is done|A notice|An answer/);
  assert.doesNotMatch(keptWords(entries, null, 1000) ?? '', /From the parent/);
  assert.equal(keptWords(entries.slice(4), null, 1000), undefined);
});

test('attached files are named with where they are, and pictures are only mentioned', () => {
  const entry = said(1, 'Like this');
  assert.ok(entry.kind === 'user');
  const id = AttachmentId.parse('0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c');
  const file = { id, kind: 'file' as const, name: 'a b.pdf', mediaType: 'application/pdf', bytes: 2048 };
  const picture = { id, kind: 'image' as const, name: 'shot.png', mediaType: 'image/png', bytes: 12 };
  const told = (...attachments: (typeof file | typeof picture)[]) =>
    keptWords([{ ...entry, user: { ...entry.user, attachments } }], null, 1000) ?? '';

  const line =
    '[Attached by the user: "a b.pdf" (application/pdf, 2.0KB), saved at ~/.cloud-swe/uploads/0b9a5c1e/a-b.pdf]';
  assert.ok(told(file).endsWith(`Like this\n${line}\n</message>`), told(file));
  assert.match(told(file, picture), /a-b\.pdf\]\n\[Attached[^]*shot\.png\]\n\[Its pictures are not shown here\]/);
});

test('a long message keeps its start and end, and says where the rest is', () => {
  const told =
    keptWords([said(1, long('A', 60_000)), said(2, 'Short'), said(3, long('B', 60_000))], null, 20_000) ?? '';
  assert.match(told, /A-START[^]*A-END[^]*Short[^]*B-START[^]*B-END/);
  assert.ok(told.length > 40_000 && told.length <= 80_000, `${told.length} characters`);
  const [, left, offset] = /(\d+) characters are left out here.*"entry":1,"offset":(\d+)/.exec(told) ?? [];
  assert.equal(Number(left) + 2 * Number(offset), long('A', 60_000).length);
});

test('when they are too many, the first and the newest stay, in their order', () => {
  const entries = Array.from({ length: 200 }, (_, at) => said(at + 1, `${at + 1}. ${'word '.repeat(200)}`));
  const told = keptWords(entries, null, 20_000) ?? '';
  const ids = [...told.matchAll(/entry="(\d+)"/g)].map(([, id]) => Number(id));
  const [first, oldest = 0, ...others] = ids;
  assert.equal(first, 1);
  assert.deepEqual(
    [oldest, ...others],
    Array.from({ length: 201 - oldest }, (_, at) => oldest + at),
  );
  assert.ok(ids.length > 60 && told.length <= 80_000);
  assert.match(told, new RegExp(`\\[${oldest - 2} more, .*"before":${oldest}\\}`));
});

test('nothing is quoted where there is no room', () => {
  for (const room of [-5000, 0, 50]) assert.equal(keptWords([said(1, long('A', 5000))], null, room), undefined);
});

// An answer so long that after two of them a window of 60,000 tokens needs a summary.
const WORK = `Work ${'word '.repeat(20_000)}`;

/** What the model was last asked over. */
const askedOver = async (rig: Awaited<ReturnType<typeof runnerRig>>, text: string) => {
  let asked = '';
  rig.send(text);
  await rig.idle();
  rig.answer((context) => {
    asked = JSON.stringify(context.messages);

    return says('Done');
  });
  rig.send('And now?');
  await rig.idle();

  return asked;
};

test('the tenth summary still has the first message as it was written, and none gets longer', async () => {
  await using rig = await runnerRig();
  rig.shrink(60_000);
  const FIRST = 'Build the thing EXACTLY like this: “no dashes — ever”';
  rig.answer(says(WORK));
  rig.send(FIRST);
  await rig.idle();
  const sizes: number[] = [];

  for (let round = 1; round <= 10; round++) {
    rig.answer(says(WORK), says(`## Goal\nThe thing\n\n## Next Steps\nSummary ${round}`), says('Went on'));
    rig.send(`Round ${round}`);
    await rig.idle();
    rig.send('Go on');
    await rig.idle();
    const summary = rig.transcript.newest(rig.conversationId, 'compaction');
    assert.ok(summary?.kind === 'compaction');
    assert.match(summary.compaction.summary, new RegExp(`Summary ${round}$`));
    assert.ok(summary.compaction.told?.includes(FIRST), `summary ${round}`);
    sizes.push(summary.compaction.told?.length ?? 0);
  }

  assert.ok(Math.max(...sizes) < 5000, sizes.join());
});

test('a summary makes room for a while, however much the person writes', async () => {
  await using rig = await runnerRig();
  // The smaller window of GPT.
  rig.shrink(272_000);
  const summarized: number[] = [];

  for (let round = 0; round < 50; round++) {
    const step = ({ messages }: Pick<Context, 'messages'>) => {
      if (!JSON.stringify(messages).includes('structured context checkpoint summary')) return says('Done');
      summarized.push(round);

      return says(`## Goal\n${'summary '.repeat(4000)}\n\n## Next Steps\n1. Go on`);
    };

    rig.answer(step, step);
    rig.send(`${round} ${'word '.repeat(12_000)}`);
    await rig.idle();
  }

  const [first = 0, second = 0, third = 0] = summarized;
  assert.ok(first >= 10, 'the window takes so many of these messages');
  assert.ok(second - first >= 0.7 * first && third - second >= 0.7 * first, summarized.join());
});

test('a rewind to before a summary goes on without it, and the next one quotes only what is still there', async () => {
  await using rig = await runnerRig();
  const { transcript, store } = rig;
  rig.answer(says(WORK), says(WORK));
  rig.send('Keep this');
  await rig.idle();
  const cut = rig.send('Take this back');
  await rig.idle();
  rig.shrink(60_000);
  rig.answer(says('## Goal\nFirst summary\n\n## Next Steps\n1. Go on'), says('Three'));
  const asked = await askedOver(rig, 'More');
  assert.match(asked, /Keep this[^]*Take this back[^]*First summary/);

  const at = rig.input(cut.operationId)?.placedEntryId ?? 0;
  const session = store.requireSession();
  const above = transcript.entries(session.conversationId, { before: at }).at(-1)?.id ?? 0;
  const fork = transcript.createConversation(transcript.requireConversation(session.conversationId).model, {
    conversation: session.conversationId,
    upto: above,
  });
  store.saveSession({ ...session, conversationId: fork });
  assert.deepEqual(
    transcript.context(fork).map(({ kind }) => kind),
    ['user', 'assistant'],
  );
  const kept = keptWords(transcript.entries(fork), null, 1000) ?? '';
  assert.match(kept, /Keep this/);
  assert.doesNotMatch(kept, /Take this back/);
});

test('a subagent has its task as it was given after a summary', async () => {
  await using rig = await runnerRig();
  rig.shrink(60_000);
  rig.answer(says(WORK), says(WORK), says('## Goal\nReview\n\n## Next Steps\n1. Go on'), says('Done'));
  rig.send('Review `a.ts` and say OK or not OK', {
    ...from('task', PARENT),
    before: '[Task]\n',
    after: '\nReport back.',
  });
  await rig.idle();
  rig.send('Go on', from('message', PARENT));
  await rig.idle();
  rig.send('Go on', from('message', PARENT));
  await rig.idle();
  const summary = rig.transcript.newest(rig.conversationId, 'compaction');
  assert.ok(summary?.kind === 'compaction');
  assert.match(summary.compaction.told ?? '', /\[Task\]\nReview `a\.ts` and say OK or not OK\nReport back\./);
});
