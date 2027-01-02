import test from 'node:test';

import type { Snapshot } from '@cloud-swe/protocol';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { sameState } from '../support/live-client.ts';

test('two clients stay in sync on messages, queued input, tools and renames', async () => {
  // The server never looks for what a client lacks while the test runs, so whatever a client sees was pushed.
  await using rig = await lifecycleRig({ LIVE_CHECK_MS: '600000' });

  const session = await rig.create();
  const clients = [await rig.events(session.id), await rig.events(session.id)];

  /** Waits until both have seen it, in what they hold already or in what comes next. */
  const both = (matches: (snapshot: Snapshot) => boolean) =>
    Promise.all(
      clients.map(async (client) => {
        const held = client.held();
        if (held === undefined || !matches(held)) await client.until(matches, 30_000);
      }),
    );

  const inTranscript = (text: string) => (snapshot: Snapshot) =>
    JSON.stringify(snapshot.history.entries).includes(text);

  const slow = { id: 'slow', name: 'bash', arguments: { command: 'until [ -f release ]; do sleep 0.05; done' } };
  await rig.accepted(await rig.send(session.id, 'first prompt', undefined, slow));
  await both(inTranscript('first prompt'));
  await both((snapshot) => snapshot.live.tools.some((tool) => tool.toolCallId === 'slow'));

  await rig.accepted(await rig.submit(session.id, { text: 'queued prompt', mode: 'followUp' }));

  await both((snapshot) =>
    snapshot.session.pending.some((input) => input.mode === 'followUp' && input.text === 'queued prompt'),
  );

  // Release the bash tool now that both clients saw it running and queued.
  await rig.sandbox(session.workspace.id, '/file', JSON.stringify({ path: 'release', content: 'go' }));

  await both(inTranscript('queued prompt'));
  await rig.settled(session.id);

  // A rename changes nothing in the transcript, so it is announced by itself.
  await rig.update(session.id, { title: 'Renamed' });
  await both((snapshot) => snapshot.session.title === 'Renamed');

  const expected = await rig.snapshot(session.id);
  await both((snapshot) => sameState(snapshot, expected));

  for (const client of clients) client.close();
});
