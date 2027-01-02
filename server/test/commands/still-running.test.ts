import assert from 'node:assert/strict';
import test from 'node:test';

import { OperationId } from '@cloud-swe/protocol';

import { saveBackground, StoredBackgroundCommand } from '../../src/commands/background-store.ts';
import { prepared, transition } from '../../src/commands/state.ts';
import { stillRunningDue } from '../../src/commands/still-running.ts';
import type { EntryBody } from '../../src/harness/entries.ts';
import { taskFrom } from '../../src/harness/said.ts';
import { adopt, closeTask, send, thread } from '../../src/harness/threads.ts';
import { fakeSession, storedSession, transcriptOf, userSaid } from '../support/fakes.ts';
import { says } from '../support/runner-rig.ts';

/** A chat with a command and a subagent at work, each of which can end. */
function busyChat() {
  const store = storedSession();
  const transcript = transcriptOf(store);
  const { conversationId } = store.requireSession();
  const id = crypto.randomUUID();
  const at = '2026-12-26T10:00:00.000Z';

  const row = StoredBackgroundCommand.parse({
    id,
    command: `cd app &&\n  make ${'x'.repeat(400)}`,
    cwd: '/',
    conversationId: String(conversationId),
    startedAt: at,
    record: prepared({ workspaceId: crypto.randomUUID(), operationId: id }, Date.parse(at)),
    checkedAt: null,
    endedAt: null,
    handedOver: true,
    wakeAt: at,
    reader: null,
  });

  saveBackground(store, row);
  const child = storedSession(fakeSession({ title: 'Reviewer' }), store.db);
  adopt(store.db, child.id, store.id, 'worker');
  const said = taskFrom(store.db, store.id, { text: 'Review the parser', hasOwnSandbox: true });
  const operationId = OperationId.parse(crypto.randomUUID());
  send(store.db, { operationId, from: store.id, to: child.id, mode: 'followUp', said, call: null });

  const add = (body: EntryBody) => transcript.append(conversationId, body).id;
  const user = (text: string) => add({ kind: 'user', user: userSaid(text) });

  return {
    id,
    child: child.id,
    user,
    answers: () => add({ kind: 'assistant', message: says('Going on') }),
    summarize: (firstKept: number) =>
      add({ kind: 'compaction', compaction: { summary: 'S', firstKept, reason: 'threshold' }, usage: says('').usage }),
    /** What the next request tells of it, which is then in the chat. */
    due: () =>
      stillRunningDue(store, transcript.context(conversationId)).map((notice) => {
        add({ kind: 'notice', notice });

        return notice.text;
      }),
    end: () => {
      const record = transition(row.record, { kind: 'sandbox_deleted' });
      saveBackground(store, { ...row, record, endedAt: at });
      const task = thread(store.db, child.id);
      assert.ok(task);
      store.transaction(() => closeTask(store.db, task));
    },
  };
}

test('after a summary the agent is told once what still runs, and after the next one again', () => {
  const chat = busyChat();
  chat.answers();
  assert.deepEqual(chat.due(), [], 'without a summary the agent has seen it all');

  chat.summarize(chat.user('Go on'));
  const [told = '', ...others] = chat.due();
  assert.deepEqual(others, []);
  assert.ok(told.length < 1500, `${told.length} characters`);
  assert.match(
    told,
    new RegExp(`Background command ${chat.id}, starting since 2026-12-26T10:00:00.000Z: cd app && make x+…`),
  );
  assert.match(told, new RegExp(`"tool":"bash_output","arguments":\\{"id":"${chat.id}"\\}.*"tool":"bash_stop"`));
  assert.match(
    told,
    new RegExp(`Subagent ${chat.child} \\("Reviewer"\\), at work.*Review the parser\n.*"task_status"`),
  );
  assert.deepEqual(chat.due(), []);

  // The next summary keeps the notice of the first one, which is old by then.
  const kept = chat.answers();
  assert.deepEqual(chat.due(), []);
  chat.summarize(kept - 1);
  assert.equal(chat.due().length, 1);
});

test('nothing is said when nothing runs, nor of what starts later in the chat', () => {
  const idle = busyChat();
  idle.end();
  idle.summarize(idle.user('Go on'));
  assert.deepEqual(idle.due(), []);

  const later = busyChat();
  later.summarize(later.user('Go on'));
  later.answers();
  assert.deepEqual(later.due(), []);
});
