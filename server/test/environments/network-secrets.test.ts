import assert from 'node:assert/strict';
import test from 'node:test';

import { allowSecret, createSession, gitServer } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { type Call, storedText } from '../support/rig.ts';

test('a network secret reaches its own hosts only, from any tool, and its value never enters the sandbox', async () => {
  const fake = await FakeGitHub.create();
  const calls: Call[][] = [];
  const bodies: string[] = [];
  // What each host received, latest last.
  const received: { host: string; authorization: string | null; key: string | null }[] = [];

  await using server = await gitServer(fake, calls, bodies, {}, (request) => {
    const { headers } = request;
    const host = new URL(request.url).hostname;
    received.push({ host, authorization: headers.get('authorization'), key: headers.get('x-api-key') });

    return new Response('ok');
  });

  const { api } = server;

  await api('/v1/environments/dev', 'PUT', {});
  const session = await createSession(api, undefined, 'base', 'dev');

  for (const secret of [
    { name: 'BEARER_KEY', value: 'sk-real-one', hosts: ['one.test'] },
    { name: 'CUSTOM_KEY', value: 'sk-real-two', hosts: ['one.test'], header: 'X-Api-Key' },
    { name: 'BARE_KEY', value: 'sk-real-three', hosts: ['two.test'], format: '{key}' },
  ])
    await allowSecret(api, calls, session.id, secret);

  const run = async (command: string) => {
    received.length = 0;

    return (await server.agent(session.id, 'bash', { command }))?.output ?? '';
  };

  const real = { host: 'one.test', authorization: 'Bearer sk-real-one', key: 'sk-real-two' };

  const output = await run(
    [
      'echo "[$BEARER_KEY]"',
      'curl -sS https://one.test/ -H "Authorization: Bearer $BEARER_KEY"',
      'curl -sS https://one.test/',
      `node -e "fetch('https://one.test/', { headers: { authorization: 'Bearer ' + process.env.BEARER_KEY } }).then((r) => r.text())"`,
      'curl -sS https://two.test/ -H "Authorization: $BARE_KEY"',
      'curl -sS https://other.test/ -H "Authorization: Bearer $BEARER_KEY"',
      'grep -rl sk-real "$HOME" /tmp || echo none',
    ].join('; '),
  );

  const placeholder = /\[(cloudswe_ph_BEARER_KEY_[0-9a-f]{32})\]/.exec(output)?.[1];
  assert.ok(placeholder, output);
  assert.match(output, /none/);
  assert.deepEqual(received, [
    real,
    real,
    real,
    { host: 'two.test', authorization: 'sk-real-three', key: null },
    { host: 'other.test', authorization: `Bearer ${placeholder}`, key: null },
  ]);

  await api('/v1/environments/dev/network-secrets/BEARER_KEY', 'PUT', { value: 'sk-real-new' });
  const again = 'echo "[$BEARER_KEY]"; curl -sS https://one.test/ -H "Authorization: Bearer $BEARER_KEY"';
  assert.ok((await run(again)).includes(placeholder), 'a new value keeps the placeholder');
  assert.deepEqual(received, [{ ...real, authorization: 'Bearer sk-real-new' }]);

  await api('/v1/environments/dev/network-secrets/BEARER_KEY', 'DELETE');
  await run(`curl -sS https://one.test/ -H "Authorization: Bearer ${placeholder}"`);
  assert.deepEqual(received, [{ ...real, authorization: `Bearer ${placeholder}` }]);

  const stored = await storedText(server.dataDir);
  assert.ok(stored.includes('BEARER_KEY'), 'the scan reads the stored records');

  for (const body of [stored, ...bodies]) assert.ok(!body.includes('sk-real-'));
});
