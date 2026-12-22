/**
 * Path: server/test/pi-harness.test.ts
 * Used by: server/package.json test script.
 * Purpose: A session's Pi harness over a real file: input is stored once and answered, work cut off by a close goes on when the file is next opened, and a file with nothing to do closes and opens again on use.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, type FauxResponseStep, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry } from '@earendil-works/pi-durable';

import { LocalPiHarness } from '../src/pi-harness.ts';
import { waitFor } from './rig.ts';

const folder = mkdtempSync(join(tmpdir(), 'pi-harness-'));

after(() => rmSync(folder, { recursive: true, force: true }));

/** A harness on the file `name` whose model gives `answers` in turn. */
function harness(name: string, answers: FauxResponseStep[]) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(answers);
  let opens = 0;

  const pi = new LocalPiHarness(
    join(folder, name),
    () => ({ models, registry: createRegistry() }),
    () => opens++,
  );

  return {
    pi,
    opens: () => opens,
    /** Sets up the first conversation and returns its ID. */
    start: async () => {
      const root = await pi.root();
      const { provider, id } = faux.getModel();
      await root.configure({ model: { provider, modelId: id } }, BG);

      return String(root.id);
    },
  };
}

const send = (pi: LocalPiHarness, conversation: string, operationId: string) =>
  pi.submit(conversation, 'hello', { operationId, whenBusy: 'followUp' });

const idle = async (pi: LocalPiHarness, conversation: string) =>
  (await pi.requireConversation(conversation)).waitForIdle(BG);

/** An answer that never comes, as a model that is still thinking when the server stops. */
const never: FauxResponseStep = (_context, options) =>
  new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

test('stores an input once per operation ID and answers it', async () => {
  const { pi, start } = harness('once.db', [fauxAssistantMessage('hi')]);
  const id = await start();
  assert.equal(await pi.submission(id, 'a'), undefined);
  await send(pi, id, 'a');
  await send(pi, id, 'a');
  await idle(pi, id);

  const submission = await pi.submission(id, 'a');
  assert.equal(submission?.status, 'done');
  assert.equal((await pi.lastPlaced(id))?.requestId, 'a');
  assert.equal(submission && (await pi.operationId(submission.id)), 'a');
  assert.deepEqual(await pi.pending(id), []);
  assert.equal(await pi.conversation('2'), undefined);
  assert.equal(await pi.conversation('01'), undefined);
  await pi.close();
  await assert.rejects(pi.pi(), /closed/);
});

test('goes on with a run that a close cut off, once the file is opened again', async () => {
  const before = harness('cut.db', [never]);
  const id = await before.start();
  await send(before.pi, id, 'a');
  assert.equal(await before.pi.busy(id), true);
  assert.deepEqual(await before.pi.pending(id), [{ operationId: 'a', status: 'running' }]);
  assert.equal(before.pi.rest(), false, 'a run keeps the file open');
  await before.pi.close();

  const after = harness('cut.db', [fauxAssistantMessage('here I am')]);
  await idle(after.pi, id);
  assert.equal((await after.pi.submission(id, 'a'))?.status, 'done');
  await after.pi.close();
});

test('closes a file with nothing to do, and opens it again on use', async () => {
  const { pi, start, opens } = harness('rest.db', [fauxAssistantMessage('one'), fauxAssistantMessage('two')]);
  const id = await start();
  await send(pi, id, 'a');
  await idle(pi, id);
  // Pi has a little to finish after the run it calls idle.
  await waitFor(() => pi.rest(), Boolean);
  assert.equal(pi.rest(), true);
  await send(pi, id, 'b');
  await idle(pi, id);
  assert.equal((await pi.submission(id, 'b'))?.status, 'done');
  assert.equal(opens(), 2);
  await pi.close();
});
