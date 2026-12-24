import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { headers, printed } from '../support/rig.ts';

test('the log says what happened to a chat, and nothing of what was in it', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();
  // Each of these reaches the server in its own way, and must not come out in a line.
  const planted = (place: string) => `planted-${place}`;
  const words: string[] = [];

  const plant = (place: string) => {
    words.push(planted(place));

    return planted(place);
  };

  let chat = '';

  const log = await printed(async () => {
    await rig.api('/v1/environments/dev', {}, 'PUT');
    await rig.api('/v1/environments/dev/variables/FOO', { value: plant('variable') }, 'PUT');
    await rig.api('/v1/environments/dev/network-secrets/KEY', { value: plant('network-secret') }, 'PUT');
    ({ id: chat } = await rig.create('dev'));
    const command = `echo ${plant('command')} > ${plant('file-name')}; cat planted-*; exit 3`;
    await rig.run(chat, plant('prompt'), rig.bash(command));
    await rig.api(`/v1/sessions/${chat}/files/content?path=${planted('file-name')}`);
    await rig.api(`/v1/sessions/${chat}/files/content?path=${plant('missing-file')}`);
    await rig.api(`/v1/sessions/${chat}/${plant('path')}?q=${plant('query')}`);
    await rig.api(`/v1/sessions/${chat}/archive?q=1`, { [plant('body')]: 1 }, 'PATCH');
    const refused = { type: 'error', error: { type: 'invalid_request_error', message: plant('answer') } };
    rig.setAnswer(() => Response.json(refused, { status: 400 }));
    await rig.accepted(await rig.send(chat, 'Again'));
    await rig.settled(chat);
    rig.setAnswer(undefined);
    rig.setIntercept(() => new Response(plant('sandbox-answer'), { status: 500 }));
    await rig.api(`/v1/sessions/${chat}/files/search?query=${plant('search')}`);
    rig.setIntercept(() => undefined);
    console.error(JSON.stringify({ event: 'Known', word: plant('known') }));
  });

  // The search finds what is there.
  assert.deepEqual(
    words.filter((word) => log.includes(word)),
    [planted('known')],
  );
  assert.equal(log.includes(headers.Authorization.slice('Bearer '.length)), false);
  const lines = log.split('\n').map((line) => JSON.parse(line.replace(/^'|'$/g, '')));
  const about = lines.filter((line) => line.chat === chat).map((line) => line.event);

  for (const event of ['Run started', 'Command started', 'Command ended', 'Run ended', 'Sandbox made', 'Call failed'])
    assert.ok(about.includes(event), `${event} is missing: ${about}`);
  assert.equal(lines.find((line) => line.event === 'Command ended')?.exitCode, 3);
  assert.ok(lines.some((line) => line.event === 'Request failed' && line.status === 404));
});
