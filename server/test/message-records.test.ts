/**
 * Path: server/test/message-records.test.ts
 * Used by: bun run test.
 * Purpose: Without a Worker: a message Pi refuses as busy hands its images back to the unsent uploads on the first attempt and on a retry, and a session's activity time reads past any number of model-only records.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ConversationBusy, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';

import { submitMessage } from '../src/sessions/messages.ts';
import { newestMessageTimes, NOTICE_KIND } from '../src/sessions/notice.ts';
import { fakeSession, memoryStorage } from './fakes.ts';

/** A session with one uploaded image no message has named, and a Pi that takes each `submit` as `answers` says. */
async function imageRig(answers: ('lost' | 'busy')[]) {
  const stored = fakeSession();
  const image = crypto.randomUUID();
  const storage = memoryStorage(new Map<string, unknown>([['session', stored]]));

  await storage.put('uploads', { ids: [image] });
  await storage.put(`attachment:${image}`, {
    model: { key: 'not-a-real-file', mediaType: 'image/png', bytes: 1, md5: '0'.repeat(32) },
    sent: false,
    withheld: null,
  });

  const host = {
    storage,
    harness: {
      pi: () => ({ conversation: () => ({ id: 1 }) }),
      storage: () => ({ submissionByRequest: () => undefined }),
      session: () => ({ busy: () => false }),
      submit: async () => {
        // Pi's receipt is lost, or Pi refuses the message outright.
        if (answers.shift() === 'lost') throw new Error('admission interrupted');
        throw new ConversationBusy(ROOT_CONVERSATION_ID);
      },
    },
  };

  const request = { operationId: crypto.randomUUID(), text: 'Look at this', mode: 'reject', attachments: [image] };
  const session = { ...stored, activeConversationId: '1', pending: [], run: { kind: 'idle' } };

  return {
    submit: async () => {
      // SAFETY: admission uses the storage and harness members above only, and validates its stored records itself.
      const result = await submitMessage(host as never, session as never, '1', request as never, true);

      return result.ok ? 'accepted' : result.code;
    },
    intent: () => storage.get(`message:${request.operationId}`),
    sent: async () => (await storage.get<{ sent: boolean }>(`attachment:${image}`))?.sent,
    unsent: async () => (await storage.get<{ ids: string[] }>('uploads'))?.ids,
    image,
  };
}

test('a message Pi refuses as busy leaves no intent and hands its image back to the unsent uploads', async () => {
  const rig = await imageRig(['busy']);

  assert.equal(await rig.submit(), 'session_busy');
  assert.equal(await rig.intent(), undefined);
  assert.deepEqual([await rig.sent(), await rig.unsent()], [false, [rig.image]]);
});

test('a retry that Pi refuses hands the image back too, though the first attempt had already marked it', async () => {
  const rig = await imageRig(['lost', 'busy']);

  assert.equal(await rig.submit(), 'message_unconfirmed');
  assert.equal(await rig.sent(), true, 'the message may have reached Pi, so its image is kept');

  assert.equal(await rig.submit(), 'session_busy');
  assert.equal(await rig.intent(), undefined);
  assert.deepEqual([await rig.sent(), await rig.unsent()], [false, [rig.image]]);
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
