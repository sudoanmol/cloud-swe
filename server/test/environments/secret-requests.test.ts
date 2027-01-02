import assert from 'node:assert/strict';
import test from 'node:test';

import { SecretRequest } from '@cloud-swe/protocol/environments';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, model, storedText, waitFor } from '../support/rig.ts';

const HOST = 'api.fakeprovider.test';
const SECRET = 'sk-requested-real-value';

const ask = (name: string, change: { header?: string; format?: string } = {}) =>
  call('request_network_secret', { name, hosts: [HOST], reason: 'To call the provider in the tests', ...change });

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

test('requested network secrets reach the environment, require an environment, and withdraw on cancel', async () => {
  const { rig, script, headers } = await secretRig();
  await using _ = rig;

  const session = await rig.create('dev');
  const path = `/v1/sessions/${session.id}`;

  const answer = (id: string, body: Record<string, string | string[] | true>) =>
    rig.api(`${path}/secret-requests/${id}`, body);

  script.push([ask('STRIPE_KEY', { format: '{key} x' }), ask('STRIPE_KEY', { format: 'Token {key}' })], []);
  const asked = await rig.run(session.id, 'Use Stripe');
  assert.match(rig.bodies[1] ?? '', /Put the scheme before the key/);
  assert.equal(asked.secretRequests.length, 1, 'the refused format never reached the user');
  assert.match(rig.lastOutput(), /sent to the user/);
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
  await waitFor(() => rig.bodies[3]);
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

  // The value is in no client view and no database.
  const views = [
    JSON.stringify(await rig.session(session.id)),
    JSON.stringify(await rig.snapshot(session.id)),
    JSON.stringify(await rig.history(session.id)),
    ...rig.bodies,
  ];

  for (const view of views) assert.equal(view.includes(SECRET), false);
  const stored = await storedText(rig.dataDir);
  // The scan finds what the databases do hold, so its miss below means something.
  assert.ok(stored.includes('Use Stripe') && stored.includes('STRIPE_KEY'), 'the scan finds the stored request');
  assert.equal(stored.includes(SECRET), false);

  // A decline is delivered too.
  script.push([ask('SAME_HEADER_KEY')], [ask('OTHER_KEY', { header: 'X-Other-Key' })], []);
  const { secretRequests } = await rig.run(session.id, 'Another one');
  assert.deepEqual(secretRequests.map(({ name }) => name).sort(), ['OTHER_KEY', 'STRIPE_KEY']);
  const second = secretRequests.find(({ name }) => name === 'OTHER_KEY');
  assert.ok(second);
  // A host's header holds one key, so that one was refused before the user saw it.
  assert.match(rig.bodies.at(-2) ?? '', /Another network secret already goes to that host in the same header/);
  const beforeDecline = rig.bodies.length;
  assert.equal((await answer(second.id, { decline: true })).status, 200);
  await waitFor(() => rig.bodies[beforeDecline]);
  assert.match(rig.bodies.at(-1) ?? '', /declined to provide the network secret OTHER_KEY/);

  // Cancelling withdraws a queued outcome instead of starting a run for it.
  script.push([ask('CANCEL_KEY', { header: 'X-Other-Key' })], []);
  const third = (await rig.run(session.id, 'Ask third')).secretRequests.find(({ name }) => name === 'CANCEL_KEY');
  assert.ok(third);

  script.push([rig.bash('sleep 10')]);
  const commandsBefore = rig.dispatches().length;
  const work = await rig.accepted(await rig.send(session.id, 'Work'));
  // This run's own command, not the one an earlier run dispatched.
  await waitFor(() => rig.dispatches()[commandsBefore]);

  const answered = await answer(third.id, { decline: true });
  assert.equal(answered.status, 200, await answered.clone().text());

  await waitFor(
    () => rig.session(session.id),
    (current) => current.pending.some(({ status }) => status === 'queued'),
  );

  const cancelled = await rig.cancel(session.id, work.runId);

  assert.deepEqual((await rig.cancelled(cancelled)).restoredMessages, []);
  assert.equal((await rig.settled(session.id)).run.kind, 'cancelled');

  const beforeCarry = rig.bodies.length;
  await rig.run(session.id, 'Carry on');
  assert.equal(rig.bodies.length, beforeCarry + 1, 'the withdrawn outcome started no run of its own');
  assert.match(rig.bodies.at(-1) ?? '', /declined to provide the network secret CANCEL_KEY[\s\S]*Carry on/);

  // A session without an environment cannot request a secret.
  const noEnv = await rig.create();
  script.push([ask('KEY')], []);
  const settled = await rig.run(noEnv.id, 'Use it');
  const result = rig.lastResult();
  assert.equal(result?.isError, true);
  assert.match(result?.output ?? '', /no environment/);
  assert.deepEqual(settled.secretRequests, []);
});

test('a key saved in Settings is sent nowhere until the user allows the host the agent found, and the agent fixes its header alone', async () => {
  const { rig, script, headers } = await secretRig();
  await using _ = rig;

  await rig.api('/v1/environments/dev/network-secrets/SAVED_KEY', { value: SECRET }, 'PUT');
  const session = await rig.create('dev');

  script.push([rig.bash('echo "K=$SAVED_KEY"')], [ask('SAVED_KEY')], []);
  const [request] = (await rig.run(session.id, 'Use the key')).secretRequests;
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
  await waitFor(() => rig.bodies[asked + 1]);
  await rig.settled(session.id);
  assert.match(rig.bodies[asked] ?? '', /allowed the network secret SAVED_KEY for api\.fakeprovider\.test/);
  assert.deepEqual(headers(), { Authorization: `Bearer ${SECRET}` });

  // The API wants another header: no card, and the next command's requests carry it.
  script.push([ask('SAVED_KEY', { header: 'X-Api-Key' })], [rig.bash('true')], []);
  assert.equal((await rig.run(session.id, 'It was refused')).secretRequests.length, 1);
  assert.deepEqual(headers(), { 'X-Api-Key': SECRET });
  assert.match(rig.bodies.at(-1) ?? '', /SAVED_KEY`: api\.fakeprovider\.test \(`X-Api-Key: \{key\}`\)/);

  // A header that servers send back would show the key to the agent.
  script.push([ask('SAVED_KEY', { header: 'Origin' })], []);
  await rig.run(session.id, 'Try another');
  assert.match(rig.lastOutput(), /Invalid header: Use a header made for keys/);

  for (const body of rig.bodies) assert.equal(body.includes(SECRET), false);
});
