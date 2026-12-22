/**
 * Path: server/test/environments.test.ts
 * Used by: bun run test.
 * Purpose: Account environments: storage limits, /v1/environments CRUD, conflicts, invalid values and hosts, and that no response carries a network value or placeholder, nor the database any value at all.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { ENVIRONMENT_LIMITS, EnvironmentView, ListEnvironmentsResponse } from '@cloud-swe/protocol/environments';

import { StateDb } from '../src/db/state.ts';
import {
  deleteEnvironment,
  networkHeaders,
  putEnvironment,
  setNetworkSecret,
  setVariable,
} from '../src/environments.ts';
import { callApi, type Json, storedText } from './rig.ts';
import { testServer } from './server.ts';

const SECRET = 'sk-network-value-never-returned';

const memoryDb = () => new StateDb(':memory:', '0'.repeat(64));

test('environment counts and variable/secret caps are enforced without blocking updates', async () => {
  const db = memoryDb();
  putEnvironment(db, 'dev');

  for (let index = 0; index < ENVIRONMENT_LIMITS.variables; index++) {
    const res = setVariable(db, 'dev', `V${index}`, 'x', { kind: 'client' });
    assert.ok(!('error' in res), `V${index}`);
  }

  assert.deepEqual(setVariable(db, 'dev', 'OVER', 'x', { kind: 'client' }), { error: 'environment_limit' });
  // Updating an existing variable at the limit still works.
  assert.ok(!('error' in setVariable(db, 'dev', 'V0', 'y', { kind: 'client' })));

  for (let index = 0; index < ENVIRONMENT_LIMITS.networkSecrets; index++) {
    const res = setNetworkSecret(db, 'dev', `N${index}`, {
      value: SECRET,
      hosts: ['api.openai.com'],
      header: `x-key-${index}`,
    });

    assert.ok(!('error' in res), `N${index}`);
  }

  assert.deepEqual(
    setNetworkSecret(db, 'dev', 'OVER_SECRET', {
      value: SECRET,
      hosts: ['api.openai.com'],
      header: 'Authorization',
    }),
    { error: 'environment_limit' },
  );

  for (let index = 1; index < ENVIRONMENT_LIMITS.environments; index++) {
    assert.ok(!('error' in putEnvironment(db, `e${index}`)));
  }

  assert.deepEqual(putEnvironment(db, 'e-over'), { error: 'environment_limit' });
  assert.equal(deleteEnvironment(db, 'e1'), true);
  assert.ok(!('error' in putEnvironment(db, 'e-over')));
});

test('network secrets become one header each, and stop at the hosts a sandbox can have and at a header in use', async () => {
  const db = memoryDb();
  putEnvironment(db, 'dev');

  const set = (name: string, hosts: string[], header = 'Authorization', format?: string) =>
    setNetworkSecret(db, 'dev', name, { value: 'user:pass', hosts, header, format });

  set('BEARER', ['a.test', 'b.test']);
  set('BARE', ['a.test'], 'x-api-key');
  set('BASIC', ['c.test'], 'Authorization', 'Basic {base64}');
  assert.deepEqual(networkHeaders(db, 'dev'), {
    'a.test': { Authorization: 'Bearer user:pass', 'x-api-key': 'user:pass' },
    'b.test': { Authorization: 'Bearer user:pass' },
    'c.test': { Authorization: `Basic ${btoa('user:pass')}` },
  });

  assert.deepEqual(set('OTHER', ['b.test', 'd.test'], 'authorization'), { error: 'network_header_conflict' });

  const more = Array.from({ length: ENVIRONMENT_LIMITS.hosts - 3 }, (_, index) => `more-${index}.test`);
  assert.ok(!('error' in set('MORE', more)));
  assert.deepEqual(set('OVER', ['over.test']), { error: 'network_host_limit' });
  // Replacing a secret counts it once, so its hosts can move at the limit.
  assert.ok(!('error' in set('BASIC', ['over.test'])));
});

test('environments: CRUD, conflicts and write-only network secrets', async (t) => {
  const server = await testServer();
  // Every response body this test sees, checked at the end for the network value and any placeholder.
  const seen: string[] = [];

  try {
    const base = server.url('/');

    const api = async (path: string, method = 'GET', body?: Json) => {
      const response = await callApi(base, path, method, body);
      const text = await response.text();
      seen.push(text);

      return { status: response.status, headers: response.headers, json: () => JSON.parse(text) };
    };

    const code = async (response: Awaited<ReturnType<typeof api>>) => ApiError.parse(response.json()).error.code;

    await t.test('signed-in only, and never cached', async () => {
      assert.equal((await fetch(new URL('/v1/environments', base))).status, 401);
      const list = await api('/v1/environments');
      assert.equal(list.status, 200);
      assert.equal(list.headers.get('cache-control'), 'no-store');
      assert.deepEqual(ListEnvironmentsResponse.parse(list.json()).environments, []);
      const missing = await api('/v1/environments/nope/variables/A', 'PUT', { value: 'x' });
      assert.equal(await code(missing), 'environment_not_found');
      assert.equal(missing.headers.get('cache-control'), 'no-store');
    });

    await t.test('round trip and name conflicts', async () => {
      assert.equal((await api('/v1/environments/dev', 'PUT', {})).status, 200);
      assert.equal(EnvironmentView.parse((await api('/v1/environments/dev', 'PUT', {})).json()).name, 'dev');

      const variable = await api('/v1/environments/dev/variables/DATABASE_URL', 'PUT', { value: 'postgres://dev' });
      assert.deepEqual(EnvironmentView.parse(variable.json()).variables.DATABASE_URL?.updatedBy, { kind: 'client' });

      assert.equal(
        await code(
          await api('/v1/environments/dev/network-secrets/DATABASE_URL', 'PUT', {
            value: 'v',
            hosts: ['api.openai.com'],
          }),
        ),
        'secret_name_conflict',
      );

      const secret = await api('/v1/environments/dev/network-secrets/OPENAI_API_KEY', 'PUT', {
        value: SECRET,
        hosts: ['api.openai.com'],
      });

      const view = EnvironmentView.parse(secret.json());
      assert.deepEqual(view.networkSecrets.OPENAI_API_KEY?.hosts, ['api.openai.com']);
      assert.equal(view.networkSecrets.OPENAI_API_KEY?.header, 'Authorization');

      assert.equal(
        await code(await api('/v1/environments/dev/variables/OPENAI_API_KEY', 'PUT', { value: 'x' })),
        'secret_name_conflict',
      );

      await api('/v1/environments/dev/network-secrets/OPENAI_API_KEY', 'PUT', {
        value: SECRET + '-2',
        hosts: ['api.openai.com', 'api.other.example'],
        header: 'x-api-key',
      });

      const [listed] = ListEnvironmentsResponse.parse((await api('/v1/environments')).json()).environments;
      assert.equal(listed?.variables.DATABASE_URL?.value, 'postgres://dev');
      assert.equal(listed?.networkSecrets.OPENAI_API_KEY?.header, 'x-api-key');

      assert.deepEqual(
        EnvironmentView.parse((await api('/v1/environments/dev/variables/DATABASE_URL', 'DELETE')).json()).variables,
        {},
      );
      assert.deepEqual(
        EnvironmentView.parse((await api('/v1/environments/dev/network-secrets/OPENAI_API_KEY', 'DELETE')).json())
          .networkSecrets,
        {},
      );

      assert.equal((await api('/v1/environments/dev', 'DELETE')).status, 204);
      assert.equal(await code(await api('/v1/environments/dev', 'DELETE')), 'environment_not_found');
    });

    await t.test('invalid names, values and hosts change nothing', async () => {
      await api('/v1/environments/dev', 'PUT', {});

      for (const [path, body] of [
        ['/v1/environments/Dev', {}],
        ['/v1/environments/dev/variables/PATH', { value: 'x' }],
        ['/v1/environments/dev/variables/OK', { value: 'a\0b' }],
        ['/v1/environments/dev/network-secrets/KEY', { value: 'a\nb', hosts: ['api.openai.com'] }],
      ] satisfies [string, Json][]) {
        assert.equal(await code(await api(path, 'PUT', body)), 'invalid_request', path);
      }

      for (const host of ['github.com', 'registry.npmjs.org', '127.0.0.1']) {
        const response = await api('/v1/environments/dev/network-secrets/KEY', 'PUT', { value: 'v', hosts: [host] });
        assert.equal(await code(response), 'invalid_host', host);
      }

      const [dev] = ListEnvironmentsResponse.parse((await api('/v1/environments')).json()).environments;
      assert.deepEqual(dev?.variables, {});
      assert.deepEqual(dev?.networkSecrets, {});
    });

    await t.test(
      'no response ever carried a network value or placeholder, and the database holds no value in the clear',
      async () => {
        const saved = await api('/v1/environments/dev/network-secrets/KEY', 'PUT', {
          value: SECRET,
          hosts: ['api.openai.com'],
        });

        assert.equal(saved.status, 200);
        await api('/v1/environments/dev/variables/PLAIN', 'PUT', { value: 'variable-value-marker' });

        for (const body of seen) {
          assert.equal(body.includes(SECRET), false);
          assert.equal(body.includes('cloudswe_ph_'), false);
        }

        const stored = await storedText(server.dataDir);
        assert.ok(stored.includes('dev'), 'the scan reads the stored rows');

        for (const value of [SECRET, 'cloudswe_ph_', 'variable-value-marker'])
          assert.equal(stored.includes(value), false);
      },
    );
  } finally {
    await server.close();
  }
});
