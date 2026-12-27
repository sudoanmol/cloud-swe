import assert from 'node:assert/strict';
import test from 'node:test';

import type { Snapshot } from '@cloud-swe/protocol';

import { sameState, sessionEvents } from '../support/event-stream.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { headers } from '../support/rig.ts';

// The heartbeat re-sends state every 15 seconds, so seeing a change sooner proves it was pushed.
const BEFORE_HEARTBEAT_MS = 5_000;

async function client(url: URL) {
  const stream = await sessionEvents(url, headers);
  let last = await stream.next();
  let closed = false;
  const waiters = new Set<() => void>();

  const pump = (async () => {
    while (!closed) {
      last = await stream.next();

      for (const waiter of waiters) waiter();
    }
  })().catch(() => {});

  const sees = async (what: string, matches: (snapshot: Snapshot) => boolean, limit = BEFORE_HEARTBEAT_MS) => {
    const started = Date.now();

    while (!matches(last)) {
      const remaining = limit - (Date.now() - started);
      assert.ok(remaining > 0, `${what}: not seen within ${limit} ms`);

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);

        const waiter = () => {
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve();
        };

        waiters.add(waiter);
      });
    }
  };

  const close = async () => {
    closed = true;
    await stream.close();
    await pump;
  };

  return { sees, close };
}

test('two clients stay in sync on messages, queued input, tools and renames', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const url = new URL(rig.conversation(session.id) + '/events', rig.base());
  const clients = [await client(url), await client(url)];

  const both = (what: string, matches: (snapshot: Snapshot) => boolean, limit?: number) =>
    Promise.all(clients.map((each) => each.sees(what, matches, limit)));

  const inTranscript = (text: string) => (snapshot: Snapshot) =>
    JSON.stringify(snapshot.history.entries).includes(text);

  const slow = { id: 'slow', name: 'bash', arguments: { command: 'until [ -f release ]; do sleep 0.05; done' } };
  await rig.accepted(await rig.send(session.id, 'first prompt', undefined, slow));
  await both('the prompt', inTranscript('first prompt'));
  await both('the tool call', (snapshot) => snapshot.live.tools.some((tool) => tool.toolCallId === 'slow'));

  await rig.accepted(await rig.submit(session.id, { text: 'queued prompt', mode: 'followUp' }));

  await both('the queued text', (snapshot) =>
    snapshot.session.pending.some((input) => input.mode === 'followUp' && input.text === 'queued prompt'),
  );

  // Release the bash tool now that both clients saw it running and queued.
  await rig.sandbox(session.workspace.id, '/file', JSON.stringify({ path: 'release', content: 'go' }));

  await both('the queued message running', inTranscript('queued prompt'), 15_000);
  await rig.settled(session.id);

  // A rename changes nothing in the transcript, so it is announced by itself.
  await rig.update(session.id, { title: 'Renamed' });
  await both('the rename', (snapshot) => snapshot.session.title === 'Renamed');

  const expected = await rig.snapshot(session.id);
  await both('the server snapshot', (snapshot) => sameState(snapshot, expected));

  await Promise.all(clients.map((each) => each.close()));
});
