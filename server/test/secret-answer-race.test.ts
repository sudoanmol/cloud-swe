/**
 * Path: server/test/secret-answer-race.test.ts
 * Used by: bun run test.
 * Purpose: A secret request's outcome is delivered once: of two answers at the same time the first wins, and a delivered outcome is marked so nothing re-sends it.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { StoredSecretRequest } from '@cloud-swe/protocol/storage';

import { putEnvironment, sandboxView } from '../src/environments.ts';
import type { FollowUpHost } from '../src/follow-ups.ts';
import { answerSecretRequest, deliverSecretAnswers, secretRequestProjection } from '../src/tools/secret-requests.ts';
import { storedSession } from './fakes.ts';

test('two answers at once return the first decision, which reaches the agent once', async () => {
  const store = storedSession();
  putEnvironment(store.db, 'dev');
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  const record = StoredSecretRequest.parse({
    request: {
      id,
      environment: 'dev',
      name: 'KEY',
      hosts: ['api.example.test'],
      header: 'Authorization',
      format: 'Bearer {key}',
      reason: 'Call the API',
      state: 'pending',
      createdAt,
    },
    delivered: false,
    afterEntry: 0,
  });

  store.db.sql
    .query(`INSERT INTO follow_ups (session_id, kind, id, record, owed) VALUES (?, 'secret', ?, ?, 0)`)
    .run(store.id, id, JSON.stringify(record));

  const admitted = new Map<string, string>();

  const host: FollowUpHost = {
    store,
    // As message admission does: one operation ID admits one text, however often it is sent.
    deliver: async ({ operationId, text }) => {
      assert.equal(admitted.get(operationId) ?? text, text);
      admitted.set(operationId, text);

      return true;
    },
    armDelivery: () => {},
    changed: () => {},
  };

  const answers = await Promise.all([
    answerSecretRequest(host, id, { value: 'review-dummy-key', hosts: ['api.example.test'] }),
    answerSecretRequest(host, id, { decline: true }),
  ]);

  assert.deepEqual(
    answers.map((answer) => answer.ok && answer.value.state),
    ['provided', 'provided'],
    'the later decline returns the first decision',
  );
  assert.deepEqual(Object.keys(sandboxView(store.db, 'dev').placeholders), ['KEY']);
  assert.equal(admitted.size, 1);
  assert.match([...admitted.values()][0] ?? '', /stored the network secret/);
  assert.equal(await deliverSecretAnswers(host), false, 'nothing is owed');
  assert.equal(JSON.stringify(secretRequestProjection(store)).includes('review-dummy-key'), false);
});
