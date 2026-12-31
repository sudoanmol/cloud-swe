import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { changesOf, checked, emptyRow, nameProblem, type Row, withPairs } from '../src/environments/rows.ts';

const row = (key: string, value: string, more: Partial<Row> = {}): Row => ({ ...emptyRow(), key, value, ...more });
const normal = (key: string, value: string) => row(key, value, { saved: { key, kind: 'normal', value } });
const network = (key: string) => row(key, '', { kind: 'network', saved: { key, kind: 'network' } });
const brief = (rows: readonly Row[]) => rows.map(({ key, value, kind }) => `${kind} ${key}=${value}`);

test('pasted pairs replace the empty row they were pasted into, and update rows of the same name', () => {
  const empty = emptyRow();
  const key = network('API_KEY');

  const pairs = [
    { key: 'A', value: '1' },
    { key: 'API_KEY', value: 'new' },
    { key: 'B', value: '2' },
  ];

  assert.deepEqual(brief(withPairs([key, empty], pairs, empty.id)), [
    'network API_KEY=new',
    'normal A=1',
    'normal B=2',
  ]);
  assert.deepEqual(brief(withPairs([key, row('Z', '9')], pairs, key.id)), [
    'network API_KEY=new',
    'normal A=1',
    'normal B=2',
    'normal Z=9',
  ]);
});

test('each row says what is wrong with it, and an empty one is nothing', () => {
  const wrong = (one: Row) => checked([one]).rows[0]?.error !== undefined;
  for (const key of ['1A', 'A-B', 'PATH', 'CLOUD_SWE_X', '']) assert.ok(wrong(row(key, 'x')), key);
  assert.ok(wrong(row('A', '', { kind: 'network' })), 'a network secret needs a value');
  assert.ok(wrong(row('A', 'one\ntwo', { kind: 'network' })), 'and has one line');
  assert.ok(wrong(row('A', 'é'.repeat(2049))), 'bytes count, not letters');
  assert.ok(!wrong(row(' A ', '')) && !wrong(network('A')));
  assert.deepEqual(checked([emptyRow()]), { rows: [], isFine: true, problem: undefined });
  assert.equal(checked([row('A', '1'), row('A', '2')]).isFine, false);
  assert.ok(checked(Array.from({ length: 51 }, (_, index) => row(`A${index}`, ''))).problem);
});

test('only what changed is saved, and what goes, goes first', () => {
  const before = [
    normal('SAME', '1'),
    normal('CHANGED', '1'),
    normal('GONE', '1'),
    normal('MOVED', '1'),
    network('KEY'),
  ];
  const [same, changed, , moved, key] = before;
  if (!same || !changed || !moved || !key) throw new Error('No rows');
  const after = [same, { ...changed, value: '2' }, { ...moved, kind: 'network' as const }, key, row('NEW', '')];

  assert.deepEqual(
    changesOf(before, after).map(({ method, kind, key: name, value }) => [method, kind, name, value]),
    [
      ['DELETE', 'normal', 'GONE', undefined],
      ['DELETE', 'normal', 'MOVED', undefined],
      ['PUT', 'normal', 'CHANGED', '2'],
      ['PUT', 'network', 'MOVED', '1'],
      ['PUT', 'normal', 'NEW', ''],
    ],
  );
});

test('an environment’s name is checked before the server is asked', () => {
  assert.equal(nameProblem('my-app-2', []), undefined);
  for (const name of ['', '-a', 'A', 'a b', 'a'.repeat(41)]) assert.ok(nameProblem(name, []), name);
  assert.ok(nameProblem('taken', ['taken']));
});
