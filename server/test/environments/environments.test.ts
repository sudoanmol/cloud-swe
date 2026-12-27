import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { ENVIRONMENT_LIMITS, EnvironmentView, ListEnvironmentsResponse } from '@cloud-swe/protocol/environments';

import {
  deleteEnvironment,
  networkHeaders,
  putEnvironment,
  requestNetworkAccess,
  setNetworkSecret,
  setVariable,
} from '../../src/environments/environments.ts';
import { adopt } from '../../src/harness/threads.ts';
import { failure } from '../../src/lib/errors.ts';
import { environmentDue } from '../../src/prompts/index.ts';
import { fakeSession, memoryDb, storedSession } from '../support/fakes.ts';
import { callApi, type Json, storedText } from '../support/rig.ts';
import { testServer } from '../support/server.ts';

const SECRET = 'sk-network-value-never-returned';

test('environment counts and variable/secret caps are enforced without blocking updates', async () => {
  const db = memoryDb();
  putEnvironment(db, 'dev');

  for (let index = 0; index < ENVIRONMENT_LIMITS.variables; index++) {
    const res = setVariable(db, 'dev', `V${index}`, 'x', { kind: 'client' });
    assert.ok(res.ok, `V${index}`);
  }

  assert.deepEqual(setVariable(db, 'dev', 'OVER', 'x', { kind: 'client' }), failure('environment_limit'));
  // Updating an existing variable at the limit still works.
  assert.ok(setVariable(db, 'dev', 'V0', 'y', { kind: 'client' }).ok);

  for (let index = 0; index < ENVIRONMENT_LIMITS.networkSecrets; index++) {
    const res = setNetworkSecret(db, 'dev', `N${index}`, {
      value: SECRET,
      hosts: ['api.openai.com'],
      header: `x-key-${index}`,
    });

    assert.ok(res.ok, `N${index}`);
  }

  assert.deepEqual(
    setNetworkSecret(db, 'dev', 'OVER_SECRET', {
      value: SECRET,
      hosts: ['api.openai.com'],
      header: 'Authorization',
    }),
    failure('environment_limit'),
  );

  for (let index = 1; index < ENVIRONMENT_LIMITS.environments; index++) {
    assert.ok(putEnvironment(db, `e${index}`).ok);
  }

  assert.deepEqual(putEnvironment(db, 'e-over'), failure('environment_limit'));
  assert.ok(deleteEnvironment(db, 'e1').ok);
  assert.ok(putEnvironment(db, 'e-over').ok);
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

  assert.deepEqual(set('OTHER', ['b.test', 'd.test'], 'authorization'), failure('network_header_conflict'));

  const more = Array.from({ length: ENVIRONMENT_LIMITS.hosts - 3 }, (_, index) => `more-${index}.test`);
  assert.ok(set('MORE', more).ok);
  assert.deepEqual(set('OVER', ['over.test']), failure('network_host_limit'));
  // A secret's own hosts count once, so it can change at the limit.
  assert.ok(set('BASIC', ['c.test']).ok);
  // One that goes nowhere yet takes none.
  assert.ok(setNetworkSecret(db, 'dev', 'UNUSED', { value: 'v' }).ok);
});

test('a key saved without hosts goes nowhere until they are allowed, and only a new host or key needs the user', () => {
  const db = memoryDb();
  putEnvironment(db, 'dev');
  const headers = () => networkHeaders(db, 'dev');

  const ask = (hosts: string[], change: { header?: string; format?: string } = {}, newKey = false) => {
    const answer = requestNetworkAccess(db, 'dev', 'KEY', { hosts, ...change }, newKey);

    return answer.ok ? answer.value : answer;
  };

  const bearer = { header: 'Authorization', format: 'Bearer {key}' };
  assert.deepEqual(ask(['a.test']), { ask: true, saved: false, hosts: ['a.test'], ...bearer });

  setNetworkSecret(db, 'dev', 'KEY', { value: 'one' });
  assert.deepEqual(headers(), {});
  assert.deepEqual(ask(['a.test']), { ask: true, saved: true, hosts: ['a.test'], ...bearer });
  assert.deepEqual(headers(), {}, 'asking alone allows nothing');

  setNetworkSecret(db, 'dev', 'KEY', { hosts: ['a.test'], ...bearer });
  assert.deepEqual(headers(), { 'a.test': { Authorization: 'Bearer one' } });
  assert.deepEqual(ask(['a.test']), { ask: false, changed: false });

  // Another header for an allowed host applies at once, and stays when nothing is said about it.
  assert.deepEqual(ask(['a.test'], { header: 'X-Api-Key' }), { ask: false, changed: true });
  assert.deepEqual(headers(), { 'a.test': { 'X-Api-Key': 'one' } });

  // Only the host the user hasn't allowed is asked for, and the header isn't touched until they do.
  const bare = { header: 'X-Api-Key', format: '{key}' };
  assert.deepEqual(ask(['a.test', 'b.test']), { ask: true, saved: true, hosts: ['b.test'], ...bare });
  assert.deepEqual(ask(['b.test'], bearer), { ask: true, saved: true, hosts: ['b.test'], ...bearer });
  assert.deepEqual(headers(), { 'a.test': { 'X-Api-Key': 'one' } });
  assert.deepEqual(ask(['a.test'], {}, true), { ask: true, saved: false, hosts: ['a.test'], ...bare });

  // A new key goes to every host the name has, so the user is shown all of them.
  assert.deepEqual(ask(['b.test'], {}, true), { ask: true, saved: false, hosts: ['a.test', 'b.test'], ...bare });

  // The same header in other letters is the same header, and keeps its format.
  assert.deepEqual(ask(['a.test'], { format: 'Token {key}' }), { ask: false, changed: true });
  assert.deepEqual(ask(['a.test'], { header: 'x-api-key' }), { ask: false, changed: false });
  assert.deepEqual(ask(['a.test'], { format: '{key}' }), { ask: false, changed: true });

  // A key replaced in Settings keeps going where it went.
  setNetworkSecret(db, 'dev', 'KEY', { value: 'two' });
  assert.deepEqual(headers(), { 'a.test': { 'X-Api-Key': 'two' } });

  // Allowing a key deleted since the request stores nothing.
  assert.deepEqual(setNetworkSecret(db, 'dev', 'GONE', { hosts: ['c.test'] }), failure('network_secret_missing'));

  // What can't be stored is refused before the user is asked.
  setNetworkSecret(db, 'dev', 'OTHER', { value: 'v', hosts: ['a.test'], ...bearer });
  assert.deepEqual(ask(['a.test'], bearer), failure('network_header_conflict'));
  const many = Array.from({ length: ENVIRONMENT_LIMITS.hosts }, (_, index) => `more-${index}.test`);
  assert.deepEqual(ask(many), failure('network_host_limit'));
});

test('environments: CRUD, conflicts and write-only network secrets', async (t) => {
  await using server = await testServer();
  // Every response body this test sees, checked at the end for the network value and any placeholder.
  const seen: string[] = [];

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
      await code(await api('/v1/environments/dev/network-secrets/DATABASE_URL', 'PUT', { value: 'v' })),
      'secret_name_conflict',
    );

    const secret = await api('/v1/environments/dev/network-secrets/OPENAI_API_KEY', 'PUT', { value: SECRET });
    assert.deepEqual(EnvironmentView.parse(secret.json()).networkSecrets.OPENAI_API_KEY?.hosts, []);

    assert.equal(
      await code(await api('/v1/environments/dev/variables/OPENAI_API_KEY', 'PUT', { value: 'x' })),
      'secret_name_conflict',
    );

    const [listed] = ListEnvironmentsResponse.parse((await api('/v1/environments')).json()).environments;
    assert.equal(listed?.variables.DATABASE_URL?.value, 'postgres://dev');
    assert.equal(listed?.networkSecrets.OPENAI_API_KEY?.header, 'Authorization');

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
      ['/v1/environments/dev/network-secrets/KEY', { value: 'a\nb' }],
      // Only an agent's request says where a key goes.
      ['/v1/environments/dev/network-secrets/KEY', { value: 'v', hosts: ['api.openai.com'] }],
    ] satisfies [string, Json][]) {
      assert.equal(await code(await api(path, 'PUT', body)), 'invalid_request', path);
    }

    assert.equal(
      await code(await api('/v1/environments/dev/network-secrets/KEY', 'PUT', { value: 'clé' })),
      'network_secret_unfit',
    );

    const [dev] = ListEnvironmentsResponse.parse((await api('/v1/environments')).json()).environments;
    assert.deepEqual(dev?.variables, {});
    assert.deepEqual(dev?.networkSecrets, {});
  });

  await t.test(
    'no response ever carried a network value or placeholder, and the database holds no value in the clear',
    async () => {
      const saved = await api('/v1/environments/dev/network-secrets/KEY', 'PUT', { value: SECRET });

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
});

test('a subagent is told of no tool for network secrets, because it has none', () => {
  const db = memoryDb();
  putEnvironment(db, 'dev');
  setNetworkSecret(db, 'dev', 'KEY', { value: SECRET, hosts: [], header: 'Authorization' });
  const [parent, child] = [1, 2].map(() => storedSession(fakeSession({ environment: 'dev' }), db));
  assert.ok(parent && child);
  adopt(db, child.id, parent.id, 'worker');

  const [told = '', toldChild = ''] = [parent, child].map((store) => environmentDue(store, [])[0]?.text);
  assert.match(told, /use `request_network_secret`/);
  assert.match(toldChild, /`KEY`: no host yet/);
  assert.doesNotMatch(toldChild, /request_network_secret|call the tool/);
  assert.match(toldChild, /report that names the key, the hosts and the header/);
  assert.doesNotMatch(told + toldChild, /\{\{/);
});
