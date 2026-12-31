import assert from 'node:assert/strict';
import test from 'node:test';

import { applySessions, type HeldSessions } from '@cloud-swe/protocol/apply';
import { LIVE_CLOSED } from '@cloud-swe/protocol/live';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { conversationTopic, liveSocket } from '../support/live-client.ts';
import { headers, refusal, waitFor } from '../support/rig.ts';
import { testServer } from '../support/server.ts';

/** A client that follows the main list. */
async function listClient(rig: Rig) {
  const socket = await rig.live();
  socket.follow({ kind: 'sessions' });
  let held: HeldSessions | undefined;

  const next = async () => {
    const frame = await socket.read();
    assert.ok(frame.kind === 'sessions', JSON.stringify(frame));
    held = applySessions(held, frame.event);
    assert.ok(held);

    return held;
  };

  return {
    next,
    async until(matches: (held: HeldSessions) => boolean) {
      let now = held ?? (await next());
      while (!matches(now)) now = await next();

      return now;
    },
    close: () => socket.close(),
  };
}

test('every client that follows the list sees each change to it, and holds what the list route answers', async () => {
  // No check in the time of the test: whatever arrives was pushed.
  await using rig = await lifecycleRig({ LIVE_CHECK_MS: '600000' });
  const first = await rig.create();
  const clients = [await listClient(rig), await listClient(rig)];
  const all = (matches: (held: HeldSessions) => boolean) => Promise.all(clients.map((client) => client.until(matches)));
  const row = (held: HeldSessions, id: string) => held.sessions.find((session) => session.id === id);

  for (const held of await all(() => true))
    assert.deepEqual(
      held.sessions.map(({ id }) => id),
      [first.id],
    );

  const second = await rig.create();
  await all((held) => held.sessions[0]?.id === second.id);

  // A run in the older chat shows as it goes, and takes the chat to the top.
  let release = () => {};
  const gate = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
  rig.setIntercept(({ search }) => (search.includes('held') ? gate : undefined));
  await rig.accepted(
    await rig.send(first.id, 'Read it', undefined, { id: 'read', name: 'read', arguments: { path: 'held' } }),
  );
  await all((held) => row(held, first.id)?.run.kind === 'running' && held.sessions[0]?.id === first.id);
  release();
  await all((held) => row(held, first.id)?.run.kind === 'completed');

  await rig.update(second.id, { title: 'Renamed' });
  await all((held) => row(held, second.id)?.title === 'Renamed');
  await rig.archive(second.id);
  await all((held) => !row(held, second.id));
  await rig.archive(second.id, 'unarchive');
  const [held] = await all((list) => row(list, second.id) !== undefined);

  // The title model may still be at work on the first chat.
  const { sessions } = await waitFor(
    () => rig.list(),
    (list) => list.sessions.every(({ title }) => title !== 'Read it'),
  );
  const same = (list: HeldSessions) => Bun.deepEquals(list.sessions, sessions);
  assert.ok(held);
  await all(same);

  await rig.retire(second.id);
  await rig.services().sweep();
  await all((list) => list.sessions.length === 1);
  for (const client of clients) client.close();
});

test('only a client that is signed in gets anything, and only as long as it is', async () => {
  await using rig = await lifecycleRig({ LIVE_CHECK_MS: '200' });
  const stranger = await liveSocket(rig.base(), {});
  stranger.follow({ kind: 'sessions' });
  assert.equal(await stranger.closed(), LIVE_CLOSED.signedOut);
  await assert.rejects(stranger.read(), /closed with 4401/);

  const live = await rig.live();
  live.follow({ kind: 'sessions' });
  assert.equal((await live.read()).kind, 'sessions');
  assert.equal((await rig.api('/v1/auth/sign-out', {})).status, 204);
  assert.equal(await live.closed(), LIVE_CLOSED.signedOut);
});

test('a connection answers a ping, stops what is unfollowed, and ends on what is no request', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  const live = await rig.live();
  live.ask({ kind: 'ping' });
  assert.deepEqual(await live.read(), { kind: 'pong' });

  // Two topics on one connection, by the client's own IDs.
  live.follow({ kind: 'sessions' }, 7);
  assert.partialDeepStrictEqual(await live.read(), { kind: 'sessions', id: 7 });
  live.follow(conversationTopic(id, '1'), 8);
  assert.partialDeepStrictEqual(await live.read(), { kind: 'conversation', id: 8 });
  live.ask({ kind: 'unfollow', id: 7 });
  await rig.update(id, { title: 'Renamed' });
  assert.partialDeepStrictEqual(await live.read(), { kind: 'conversation', id: 8, events: [{ kind: 'session' }] });
  live.ask({ kind: 'ping' });
  assert.deepEqual(await live.read(), { kind: 'pong' }, 'nothing came for the list');

  live.say('{"kind":"follow"}');
  assert.equal(await live.closed(), LIVE_CLOSED.badRequest);

  // As many as a client may follow, and one more.
  const greedy = await rig.live();
  for (let at = 0; at <= 32; at++) greedy.follow({ kind: 'sessions' }, at);
  assert.equal(await greedy.closed(), LIVE_CLOSED.badRequest);
});

test('the route is only for sockets', async () => {
  await using server = await testServer();
  const plain = await fetch(server.url('/v1/live'), { headers });
  assert.deepEqual(await refusal(plain), { status: 400, code: 'invalid_request' });
  const unsigned = await fetch(server.url('/v1/live'));
  assert.deepEqual(await refusal(unsigned), { status: 401, code: 'unauthorized' });
});
