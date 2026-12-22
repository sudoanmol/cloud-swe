/**
 * Path: server/test/network-secrets.test.ts
 * Used by: bun run test.
 * Purpose: Network secrets end to end: a command holds only a placeholder, its requests to the secret's hosts arrive with the real key in the header the API asks for, whatever tool made them, and changing or deleting the secret reaches the next command.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Response as WorkerResponse } from 'miniflare';

import { createSession, gitWorker, send, settled } from './git-env.ts';
import { FakeGitHub } from './github-fake.ts';
import { toolResults } from './provider-request.ts';
import { type Call, storedText } from './rig.ts';

test(
  'a network secret reaches its own hosts only, from any tool, and its value never enters the sandbox',
  { timeout: 120_000 },
  async () => {
    const fake = await FakeGitHub.create();
    const calls: Call[][] = [];
    const bodies: string[] = [];
    // What each host received, latest last.
    const received: { host: string; authorization: string | null; key: string | null }[] = [];

    const worker = await gitWorker(fake, calls, bodies, {}, (request) => {
      const { headers } = request;
      const host = new URL(request.url).hostname;
      received.push({ host, authorization: headers.get('authorization'), key: headers.get('x-api-key') });

      return new WorkerResponse('ok');
    });

    const { api } = worker;

    const secret = (name: string, body: Record<string, string | string[]>) =>
      api(`/v1/environments/dev/network-secrets/${name}`, 'PUT', body);

    try {
      await api('/v1/environments/dev', 'PUT', {});
      await secret('BEARER_KEY', { value: 'sk-real-one', hosts: ['one.test'] });
      await secret('CUSTOM_KEY', { value: 'sk-real-two', hosts: ['one.test'], header: 'X-Api-Key' });
      await secret('BARE_KEY', { value: 'sk-real-three', hosts: ['two.test'], format: '{key}' });
      const session = await createSession(api, undefined, 'base', 'dev');

      const run = async (command: string) => {
        calls.push([{ id: crypto.randomUUID(), name: 'bash', arguments: { command } }]);
        received.length = 0;
        await send(api, session.id, 'Run it');
        await settled(api, session.id);

        return toolResults(bodies.at(-1) ?? '').at(-1)?.output ?? '';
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

      await secret('BEARER_KEY', { value: 'sk-real-new', hosts: ['one.test'] });
      const again = 'echo "[$BEARER_KEY]"; curl -sS https://one.test/ -H "Authorization: Bearer $BEARER_KEY"';
      assert.ok((await run(again)).includes(placeholder), 'a new value keeps the placeholder');
      assert.deepEqual(received, [{ ...real, authorization: 'Bearer sk-real-new' }]);

      await api('/v1/environments/dev/network-secrets/BEARER_KEY', 'DELETE');
      await run(`curl -sS https://one.test/ -H "Authorization: Bearer ${placeholder}"`);
      assert.deepEqual(received, [{ ...real, authorization: `Bearer ${placeholder}` }]);

      const stored = await storedText(worker.storage);
      assert.ok(stored.includes('BEARER_KEY'), 'the scan reads the Thread records');

      for (const body of [stored, ...bodies]) assert.ok(!body.includes('sk-real-'));
    } finally {
      await worker.close();
    }
  },
);
