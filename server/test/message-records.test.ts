/**
 * Path: server/test/message-records.test.ts
 * Used by: bun run test.
 * Purpose: Without a server: a message Pi refuses as busy hands its images back to the unsent uploads on the first attempt and on a retry, and a session's activity time reads past any number of model-only records.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { SubmitMessageRequest } from '@cloud-swe/protocol';
import { ConversationBusy, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';

import { Attachments } from '../src/attachments.ts';
import { success } from '../src/errors.ts';
import { submitMessage } from '../src/sessions/messages.ts';
import { newestMessageTimes, NOTICE_KIND } from '../src/sessions/notice.ts';
import { storedSession } from './fakes.ts';
import { png } from './images.ts';

const folder = mkdtempSync(join(tmpdir(), 'message-records-'));

after(() => rmSync(folder, { recursive: true, force: true }));

/** A session with one uploaded image no message has named, and a Pi that takes each `submit` as `answers` says. */
async function imageRig(answers: ('lost' | 'busy')[]) {
  const store = storedSession();
  const session = store.requireSession();
  const attachments = new Attachments(store.db, folder, store.id);
  const image = crypto.randomUUID();
  await attachments.upload(image, 'model', { mediaType: 'image/png', bytes: png(1, 1) });

  const host = {
    store,
    attachments,
    harness: {
      submission: async () => undefined,
      busy: async () => false,
      submit: async () => {
        // Pi's receipt is lost, or Pi refuses the message outright.
        if (answers.shift() === 'lost') throw new Error('admission interrupted');
        throw new ConversationBusy(ROOT_CONVERSATION_ID);
      },
    },
  };

  const request = SubmitMessageRequest.parse({
    operationId: crypto.randomUUID(),
    text: 'Look at this',
    attachments: [image],
  });

  const view = { ...session, activeConversationId: '1', pending: [], run: { kind: 'idle' } };

  return {
    submit: async () => {
      // SAFETY: admission uses the harness and session members above only.
      const result = await submitMessage(host as never, view as never, '1', request, success('anthropic'));

      return result.ok ? 'accepted' : result.code;
    },
    intent: () => store.message(request.operationId),
    sent: () => attachments.get(image)?.sent,
  };
}

test('a message Pi refuses as busy leaves no intent and hands its image back to the unsent uploads', async () => {
  const rig = await imageRig(['busy']);

  assert.equal(await rig.submit(), 'session_busy');
  assert.equal(rig.intent(), undefined);
  assert.equal(rig.sent(), false);
});

test('a retry that Pi refuses hands the image back too, though the first attempt had already marked it', async () => {
  const rig = await imageRig(['lost', 'busy']);

  assert.equal(await rig.submit(), 'message_unconfirmed');
  assert.equal(rig.sent(), true, 'the message may have reached Pi, so its image is kept');

  assert.equal(await rig.submit(), 'session_busy');
  assert.equal(rig.intent(), undefined);
  assert.equal(rig.sent(), false);
});

test("a session's activity time reads past model-only records to the newest message, however many there are", async () => {
  const written = Date.parse('2026-12-01T10:00:00.000Z');
  const said = { id: 1, kind: 'cloud-swe.user', model: [{ role: 'user', content: 'hello', timestamp: written }] };

  /** A conversation whose newest `notices` records are for the model only, read newest first a page at a time. */
  const conversation = (notices: number) => {
    const newestFirst = [
      ...Array.from({ length: notices }, (_, index) => ({
        id: notices + 1 - index,
        kind: NOTICE_KIND,
        model: [{ role: 'user', content: 'withdrawn', timestamp: written + 60_000 }],
      })),
      said,
    ];

    let reads = 0;

    return {
      reads: () => reads,
      entries: async (_query: { order: string }, size: number, cursor: number | undefined) => {
        const from = cursor ?? 0;
        reads++;

        return {
          items: newestFirst.slice(from, from + size),
          next: from + size < newestFirst.length ? from + size : undefined,
        };
      },
    };
  };

  for (const notices of [0, 15, 16, 40]) {
    const history = conversation(notices);

    // SAFETY: the read uses `entries` only, with the record fields above.
    assert.deepEqual(await newestMessageTimes(history as never), [written], `${notices} notices`);
  }

  // A history of notices alone has no message's time, and the read ends with it.
  const empty = { entries: async () => ({ items: [], next: undefined }) };
  // SAFETY: as above.
  assert.deepEqual(await newestMessageTimes(empty as never), []);

  const first = conversation(3);
  // SAFETY: as above.
  await newestMessageTimes(first as never);
  assert.equal(first.reads(), 1, 'one page is enough when it holds a message');
});
