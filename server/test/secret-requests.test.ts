/**
 * Path: server/test/secret-requests.test.ts
 * Used by: bun run test.
 * Purpose: request_network_secret: the user's value goes to the environment and never into Thread storage, Pi records or SSE; the outcome reaches the agent; the next command gets the placeholder and its sandbox the header that carries the value; a cancellation withdraws a queued outcome.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse } from '@cloud-swe/protocol';
import { SecretRequest } from '@cloud-swe/protocol/environments';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, model, storedText, waitFor } from './rig.ts';

const HOST = 'api.fakeprovider.test';
const SECRET = 'sk-requested-real-value';

const ask = (name: string, change: { header?: string; format?: string } = {}) => ({
  id: crypto.randomUUID(),
  name: 'request_network_secret',
  arguments: { name, hosts: [HOST], reason: 'To call the provider in the tests', ...change },
});

/** A rig whose model follows a script, with the sandbox double's header updates kept. */
async function secretRig() {
  const rig = await lifecycleRig();
  const script: Call[][] = [];
  rig.setAnswer(() => modelAnswer(model.id, script.shift() ?? []));
  await rig.api('/v1/environments/dev', {}, 'PUT');

  /** The headers the sandbox's requests to HOST get now. */
  const headers = () => JSON.parse(rig.requests('POST', /\/headers$/).at(-1)?.body ?? '{}').headers?.[HOST];

  return { rig, script, headers };
}

test(
  'requested network secrets reach the environment, require an environment, and withdraw on cancel',
  { timeout: 120_000 },
  async () => {
    const { rig, script, headers } = await secretRig();

    try {
      const session = await rig.create('dev');
      const path = `/v1/sessions/${session.id}`;

      const answer = (id: string, body: Record<string, string | string[] | true>) =>
        rig.api(`${path}/secret-requests/${id}`, body);

      script.push([ask('STRIPE_KEY', { format: 'Token {key}' })], []);
      await rig.accepted(await rig.send(session.id, 'Use Stripe'));
      const asked = await rig.settled(session.id);
      assert.match(toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '', /sent to the user/);
      const [request] = asked.secretRequests;
      assert.equal(request?.state, 'pending');
      assert.deepEqual(request.hosts, [HOST]);
      assert.equal(request.header, 'Authorization');
      assert.equal(request.format, 'Token {key}');

      assert.equal((await answer(crypto.randomUUID(), { decline: true })).status, 404);
      assert.equal((await answer(request.id, { value: SECRET, hosts: ['evil.test'] })).status, 400);
      assert.equal((await answer(request.id, { allow: true })).status, 400, 'a key nobody has entered');

      // The outcome starts a run; its first command sees the placeholder, and its requests get the value.
      script.push([rig.bash('echo "K=$STRIPE_KEY"')], []);
      const provided = await answer(request.id, { value: SECRET });
      assert.equal(provided.status, 200, await provided.clone().text());
      assert.equal(SecretRequest.parse(await provided.json()).state, 'provided');
      await waitFor(
        async () => rig.bodies.length,
        (count) => count >= 4,
      );
      const done = await rig.settled(session.id);
      assert.equal(done.secretRequests[0]?.state, 'provided');
      assert.match(rig.bodies[2] ?? '', /stored the network secret STRIPE_KEY for api\.fakeprovider\.test/);

      const placeholder = /K=(cloudswe_ph_STRIPE_KEY_[0-9a-f]{32})/.exec(
        toolResults(rig.bodies[3] ?? '').at(-1)?.output ?? '',
      )?.[1];

      assert.ok(placeholder, 'the command got the placeholder');

      // A repeat changes nothing.
      const repeat = await answer(request.id, { decline: true });
      assert.equal(SecretRequest.parse(await repeat.json()).state, 'provided');

      assert.deepEqual(headers(), { Authorization: `Token ${SECRET}` });

      // The value is in no client view and no Thread or Pi record.
      const views = [
        JSON.stringify(await rig.session(session.id)),
        JSON.stringify(await rig.snapshot(session.id)),
        JSON.stringify(await rig.history(session.id)),
        ...rig.bodies,
      ];

      for (const view of views) assert.equal(view.includes(SECRET), false);
      const stored = await storedText(rig.storage);
      // The scan finds what the Thread does store, so its miss below means something.
      assert.ok(stored.includes('Use Stripe') && stored.includes('STRIPE_KEY'), 'the scan finds the stored request');
      assert.equal(stored.includes(SECRET), false);

      // A decline is delivered too.
      script.push([ask('SAME_HEADER_KEY')], [ask('OTHER_KEY', { header: 'X-Other-Key' })], []);
      await rig.accepted(await rig.send(session.id, 'Another one'));
      const { secretRequests } = await rig.settled(session.id);
      assert.deepEqual(secretRequests.map(({ name }) => name).sort(), ['OTHER_KEY', 'STRIPE_KEY']);
      const second = secretRequests.find(({ name }) => name === 'OTHER_KEY');
      assert.ok(second);
      // A host's header holds one key, so that one was refused before the user saw it.
      assert.match(rig.bodies.at(-2) ?? '', /Another network secret already goes to that host in the same header/);
      const beforeDecline = rig.bodies.length;
      assert.equal((await answer(second.id, { decline: true })).status, 200);
      await waitFor(
        async () => rig.bodies.length,
        (count) => count > beforeDecline,
      );
      assert.match(rig.bodies.at(-1) ?? '', /declined to provide the network secret OTHER_KEY/);

      // Cancelling withdraws a queued outcome instead of starting a run for it.
      script.push([ask('CANCEL_KEY', { header: 'X-Other-Key' })], []);
      await rig.accepted(await rig.send(session.id, 'Ask third'));
      const third = (await rig.settled(session.id)).secretRequests.find(({ name }) => name === 'CANCEL_KEY');
      assert.ok(third);

      script.push([rig.bash('sleep 10')]);
      const commandsBefore = rig.requests('POST', /\/commands$/).length;
      const work = await rig.accepted(await rig.send(session.id, 'Work'));
      // This run's own command, not the one an earlier run dispatched.
      await waitFor(async () => rig.requests('POST', /\/commands$/).length > commandsBefore || undefined);

      const answered = await answer(third.id, { decline: true });
      assert.equal(answered.status, 200, await answered.clone().text());

      await waitFor(
        () => rig.session(session.id),
        (current) => current.pending.some(({ status }) => status === 'queued'),
      );

      const cancelled = await rig.api(`${path}/conversations/1/cancel`, {
        operationId: crypto.randomUUID(),
        runId: work.runId,
      });

      assert.equal(cancelled.status, 202, await cancelled.clone().text());
      assert.deepEqual(CancelRunResponse.parse(await cancelled.json()).restoredMessages, []);
      assert.equal((await rig.settled(session.id)).run.kind, 'cancelled');

      const beforeCarry = rig.bodies.length;
      await rig.accepted(await rig.send(session.id, 'Carry on'));
      await rig.settled(session.id);
      assert.equal(rig.bodies.length, beforeCarry + 1, 'the withdrawn outcome started no run of its own');
      assert.match(rig.bodies.at(-1) ?? '', /declined to provide the network secret CANCEL_KEY[\s\S]*Carry on/);

      // A session without an environment cannot request a secret.
      const noEnv = await rig.create();
      script.push([ask('KEY')], []);
      await rig.accepted(await rig.send(noEnv.id, 'Use it'));
      const settled = await rig.settled(noEnv.id);
      const result = toolResults(rig.bodies.at(-1) ?? '').at(-1);
      assert.equal(result?.isError, true);
      assert.match(result?.output ?? '', /no environment/);
      assert.deepEqual(settled.secretRequests, []);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a key saved in Settings is sent nowhere until the user allows the host the agent found, and the agent fixes its header alone',
  { timeout: 120_000 },
  async () => {
    const { rig, script, headers } = await secretRig();
    const output = () => toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '';

    try {
      await rig.api('/v1/environments/dev/network-secrets/SAVED_KEY', { value: SECRET }, 'PUT');
      const session = await rig.create('dev');

      script.push([rig.bash('echo "K=$SAVED_KEY"')], [ask('SAVED_KEY')], []);
      await rig.accepted(await rig.send(session.id, 'Use the key'));
      const [request] = (await rig.settled(session.id)).secretRequests;
      assert.match(rig.bodies[0] ?? '', /SAVED_KEY`: no host yet/);
      assert.match(rig.bodies[1] ?? '', /K=cloudswe_ph_SAVED_KEY_/);
      assert.equal(headers(), undefined);
      assert.ok(request);
      assert.deepEqual([request.saved, request.hosts], [true, [HOST]]);

      const path = `/v1/sessions/${session.id}/secret-requests/${request.id}`;
      assert.equal((await rig.api(path, { value: 'another' })).status, 400, 'the card has no field for a key');
      script.push([rig.bash('true')], []);
      const asked = rig.bodies.length;
      assert.equal((await rig.api(path, { allow: true })).status, 200);
      await waitFor(
        () => rig.bodies.length,
        (count) => count >= asked + 2,
      );
      await rig.settled(session.id);
      assert.match(rig.bodies[asked] ?? '', /allowed the network secret SAVED_KEY for api\.fakeprovider\.test/);
      assert.deepEqual(headers(), { Authorization: `Bearer ${SECRET}` });

      // The API wants another header: no card, and the next command's requests carry it.
      script.push([ask('SAVED_KEY', { header: 'X-Api-Key' })], [rig.bash('true')], []);
      await rig.accepted(await rig.send(session.id, 'It was refused'));
      assert.equal((await rig.settled(session.id)).secretRequests.length, 1);
      assert.deepEqual(headers(), { 'X-Api-Key': SECRET });
      assert.match(rig.bodies.at(-1) ?? '', /SAVED_KEY`: api\.fakeprovider\.test \(`X-Api-Key: \{key\}`\)/);

      // A header that servers send back would show the key to the agent.
      script.push([ask('SAVED_KEY', { header: 'Origin' })], []);
      await rig.accepted(await rig.send(session.id, 'Try another'));
      await rig.settled(session.id);
      assert.match(output(), /Invalid header: Use a header made for keys/);

      for (const body of rig.bodies) assert.equal(body.includes(SECRET), false);
    } finally {
      await rig.close();
    }
  },
);
