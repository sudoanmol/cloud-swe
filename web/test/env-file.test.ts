import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { parseEnvFile } from '../src/environments/env-file.ts';

const read = (file: string) => Object.fromEntries(parseEnvFile(file).map(({ key, value }) => [key, value]));

test('a pasted .env file becomes its names and values', () => {
  const file = [
    '# Payments',
    'STRIPE_KEY=sk_test_123   # from the dashboard',
    '',
    'export DATABASE_URL="postgres://me:p#ss@db/app?x=1"',
    "GREETING='it is $5 \\n as it stands' # a comment",
    'EMPTY=',
    'NOTED= # nothing yet',
    'COLOR=#fff',
    'HASH=abc#def',
    '  SPACED  =  two words  ',
    'JSON={"a":"b=c"}',
    'TICKS=`say "hi"`',
    'not a pair',
    'LINES="one\\ntwo \\"three\\""',
  ].join('\r\n');

  assert.deepEqual(read(file), {
    STRIPE_KEY: 'sk_test_123',
    DATABASE_URL: 'postgres://me:p#ss@db/app?x=1',
    GREETING: 'it is $5 \\n as it stands',
    EMPTY: '',
    NOTED: '',
    COLOR: '#fff',
    HASH: 'abc#def',
    SPACED: 'two words',
    JSON: '{"a":"b=c"}',
    TICKS: 'say "hi"',
    LINES: 'one\ntwo "three"',
  });
});

test('a value in quotes goes over several lines, and what follows is still read', () => {
  const key = '-----BEGIN KEY-----\nab/c==\nX=Y\n-----END KEY-----';
  assert.deepEqual(read(`A="${key}"\nB=2`), { A: key, B: '2' });
  assert.deepEqual(read(`A='${key}' # done\nB=2`), { A: key, B: '2' });
});

test('an unclosed quote takes only its own line', () => {
  assert.deepEqual(read(`A="open\nB=2`), { A: '"open', B: '2' });
});

test('the last value of a name counts, and nothing comes of what has no pair', () => {
  assert.deepEqual(read('A=1\nA=2'), { A: '2' });
  assert.deepEqual(parseEnvFile(''), []);
  assert.deepEqual(parseEnvFile('hello\nhttps://example.com/?a=b'), []);
});
