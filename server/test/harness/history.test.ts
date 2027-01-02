import assert from 'node:assert/strict';
import test from 'node:test';

import { BackgroundCommand } from '@cloud-swe/protocol/background';
import type { AssistantMessage } from '@earendil-works/pi-ai';

import { modelMessages } from '../../src/harness/context.ts';
import { findInHistory, newestHistory, readEntry } from '../../src/harness/history.ts';
import { searchSessions } from '../../src/sessions/search.ts';
import { MODEL, storedSession, transcriptOf, userSaid } from '../support/fakes.ts';
import { says } from '../support/runner-rig.ts';

// Nothing here knows a secret of the account's.
const credentials = { secrets: () => [] };
const GEMINI = { provider: 'google', id: 'gemini-4-neon', effort: 'high' } as const;

/** A chat whose entries are written by hand, and what its own agent and another's read of it. */
function written() {
  const store = storedSession();
  const transcript = transcriptOf(store);
  let conversation = store.requireSession().conversationId;
  const source = (isOwn: boolean) => ({ transcript, conversation, isOwn, secrets: ['hunter2-hunter2'] });

  const chat = {
    own: () => source(true),
    others: () => source(false),
    transcript,
    /** What the search of the person's finds. */
    found: (words: string) => searchSessions({ db: store.db, credentials }, words, undefined, 10).results,
    user: (text: string) => transcript.append(conversation, { kind: 'user', user: userSaid(text) }).id,
    /** The end of a background command, as the agent is told of it. */
    ended: (output: string) => {
      const command = BackgroundCommand.parse({
        id: crypto.randomUUID(),
        command: 'make',
        cwd: '/',
        conversationId: String(conversation),
        startedAt: '2026-01-01T00:00:00.000Z',
        checkedAt: null,
        state: 'running',
        stopping: false,
      });
      const before = '[Your background command: exited]\n\nThe end of its output:\n';

      return transcript.append(conversation, {
        kind: 'user',
        user: { ...userSaid(output), from: { kind: 'command', command }, before },
      }).id;
    },
    /** A call of `bash` and its result, which is what is returned. */
    ran: (command: string, output: string, message: Partial<AssistantMessage> = {}) => {
      const asked = says('Running it', { id: 'call-1', name: 'bash', arguments: { command } });
      const { id } = transcript.append(conversation, { kind: 'assistant', message: { ...asked, ...message } });

      return transcript.append(conversation, {
        kind: 'tool_result',
        call: { entryId: id, callId: 'call-1' },
        result: { toolName: 'bash', content: [{ type: 'text', text: output }], isError: true, diagnostics: [] },
      }).id;
    },
    summarize: () => {
      const summary = { summary: 'We ran something.', firstKept: chat.user('Go on'), reason: 'threshold' as const };
      transcript.append(conversation, { kind: 'compaction', compaction: summary, usage: says('').usage });
    },
    setModel: (model: typeof MODEL | typeof GEMINI) => transcript.setModel(conversation, model),
    cutBefore: (id: number) => {
      conversation = transcript.createConversation(MODEL, { conversation, upto: id - 1 });
    },
    model: () => JSON.stringify(modelMessages(transcript.context(conversation))),
  };

  return chat;
}

test('what a summary left out is found by its words and read in full, whatever came after', () => {
  const chat = written();
  const error = 'E1234: the frobnicator at 0x7f3a is out of phase';
  const failed = chat.ran('make frob', `Building\n${'line\n'.repeat(200)}${error}\nmake: *** [frob] Error 2`);
  assert.doesNotMatch(chat.model(), /thread_read/, 'only a chat with a summary is told of it');

  const isFound = () => {
    assert.ok(!chat.model().includes(error), 'the model no longer has it');
    assert.match(chat.model(), /thread_read/);
    const found = findInHistory(chat.own(), 'FROBNICATOR AT');
    assert.match(found, new RegExp(`#${failed} .*result of bash: ….*${error}`));
    assert.match(readEntry(chat.own(), failed, 0) ?? '', new RegExp(`Building[^]*${error}[^]*Error 2$`));
  };

  chat.summarize();
  isFound();
  chat.setModel(GEMINI);
  chat.ran('ls', 'src', { provider: GEMINI.provider, model: GEMINI.id });
  chat.summarize();
  isFound();
  chat.setModel(MODEL);
  chat.summarize();
  isFound();
});

test('matches come newest first, and a long message in parts that make it up again', () => {
  const chat = written();
  const long = Array.from({ length: 9000 }, (_, line) => `row ${line}`).join('\n');
  const [first, second] = [chat.ran('seq', long), chat.user('That row 77 again')];
  const found = findInHistory(chat.own(), 'row 77').split('\n');
  assert.deepEqual([found[0]?.split(' ')[0], found[1]?.split(' ')[0]], [`#${second}`, `#${first}`]);

  const parts: string[] = [];

  for (let offset: number | undefined = 0; offset !== undefined;) {
    const [, part, next]: (string | undefined)[] =
      /^[^\n]*:\n([^]*?)(?:\n\[… go on with `offset` (\d+), of \d+ characters\])?$/.exec(
        readEntry(chat.own(), first, offset) ?? '',
      ) ?? [];
    assert.ok(part && part.length <= 20_000);
    parts.push(part);
    offset = next === undefined ? undefined : Number(next);
  }

  assert.equal(parts.join(''), long);
  assert.equal(parts.length, Math.ceil(long.length / 20_000));
});

test('a message that a rewind undid is neither found nor read', () => {
  const chat = written();
  const kept = chat.user('The first plan');
  const undone = chat.user('The second plan');
  chat.cutBefore(undone);

  assert.match(findInHistory(chat.own(), 'plan'), new RegExp(`^#${kept} [^]*`));
  assert.doesNotMatch(findInHistory(chat.own(), 'plan'), /second/);
  assert.equal(readEntry(chat.own(), undone, 0), undefined);
  assert.doesNotMatch(newestHistory(chat.own(), undefined), /second/);
});

test('no answer holds a secret, and a search for one finds nothing', () => {
  const chat = written();
  const id = chat.ran('env', 'PASSWORD=hunter2-hunter2');

  assert.match(findInHistory(chat.own(), 'hunter2'), /^Nothing/);
  assert.doesNotMatch(findInHistory(chat.own(), 'PASSWORD'), /hunter2/);
  assert.doesNotMatch(readEntry(chat.own(), id, 0) ?? '', /hunter2/);
  assert.doesNotMatch(newestHistory(chat.own(), undefined), /hunter2/);
});

test("another chat's agent reads what was said and called, and no results", () => {
  const chat = written();
  const id = chat.ran('make frob', 'E1234');

  assert.match(newestHistory(chat.others(), undefined), /Running it[^]*make frob/);
  assert.match(findInHistory(chat.others(), 'E1234'), /^Nothing/);
  assert.equal(readEntry(chat.others(), id, 0), undefined);

  // Nor what a command wrote that ended later.
  const ended = chat.ended('E5678');
  assert.match(readEntry(chat.own(), ended, 0) ?? '', /<quoted>\nE5678\n<\/quoted>$/);
  assert.match(readEntry(chat.others(), ended, 0) ?? '', /server:\n\[Your background command: exited\]$/);
  assert.match(findInHistory(chat.others(), 'E5678'), /^Nothing/);
  assert.equal(chat.transcript.entry(chat.own().conversation, ended)?.kind, 'user');
  assert.deepEqual(chat.found('E5678'), []);
  assert.equal(chat.found('Running it').length, 1);
});

test('the newest messages come oldest first, and lead further back', () => {
  const chat = written();
  const ids = Array.from({ length: 25 }, (_, turn) => chat.user(`Turn ${turn}.`));
  const newest = newestHistory(chat.own(), undefined);
  assert.match(newest, new RegExp(`^\\[Older messages: \`before\` ${ids[5]}\\][^]*Turn 5\\.[^]*Turn 24\\.$`));
  assert.match(newestHistory(chat.own(), ids[5]), /^#[^]*Turn 0\.[^]*Turn 4\.$/);
});
