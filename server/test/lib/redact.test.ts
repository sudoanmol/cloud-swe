import assert from 'node:assert/strict';
import test from 'node:test';

import { Credentials } from '../../src/account/credentials.ts';
import { redactSecrets } from '../../src/lib/redact.ts';
import { memoryDb } from '../support/fakes.ts';

// Made here, so no key in this file looks real to a secret scanner.
const letters = (length: number) => 'aB3'.repeat(length).slice(0, length);
const edge = (side: string, kind: string) => `-----${side} ${kind} KEY-----`;

test('a value the server knows is taken out however it is written', () => {
  const known = 'p@ss "word"\nline/2';

  for (const written of [known, JSON.stringify({ known }), `https://db.test/?key=${encodeURIComponent(known)}`]) {
    const clean = redactSecrets(written, [known]);
    assert.ok(clean.includes('[redacted]'), clean);
    assert.doesNotMatch(clean, /p(?:@|%40)ss|line/);
  }

  assert.equal(redactSecrets('half a pair', ['half \uD800 a pair']), 'half a pair');
  // One value that starts with another leaves no tail.
  assert.equal(redactSecrets('longvalue-and-more', ['longvalue', 'longvalue-and-more']), '[redacted]');
  assert.equal(redactSecrets('port 8080 is true', ['true', '8080', '']), 'port 8080 is true');
});

test("the trace service's key is taken out, whole or alone", () => {
  const [bearer, other] = ['plain-words-as-a-key', 'x/y+z=-of-another'];
  const headers = `Authorization=Bearer%20${bearer},x-team = ${encodeURIComponent(other)} ,x-version=4`;

  const known = new Credentials(memoryDb(), {
    GITHUB_APP_CLIENT_ID: '',
    GITHUB_APP_CLIENT_SECRET: '',
    GITHUB_APP_PRIVATE_KEY: '',
    MASTER_KEY: 'ab'.repeat(32),
    OTEL_EXPORTER_OTLP_HEADERS: headers,
  }).secrets();

  for (const written of [headers, `it is ${bearer}`, `it is ${other}`]) {
    const clean = redactSecrets(written, known);
    assert.ok(clean.includes('[redacted]'), clean);
    assert.doesNotMatch(clean, /plain-words|of-another/);
  }

  assert.equal(redactSecrets('version 4', known), 'version 4');
});

test('keys of known formats are taken out, whoever they belong to', () => {
  const keys = [
    `sk-ant-api03-${letters(40)}`,
    `sk-proj-${letters(40)}`,
    `sk-lf-${letters(32)}`,
    `AIza${letters(35)}`,
    `ghs_${letters(36)}`,
    `ghs_123456_eyJ${letters(20)}.${letters(30)}.${letters(20)}`,
    `github_pat_${letters(60)}`,
    `AKIA${'A1'.repeat(8)}`,
    `sk_live_${letters(24)}`,
    `pk_test_${letters(24)}`,
    `hf_${letters(34)}`,
    `npm_${letters(36)}`,
    `xoxb-${letters(24)}`,
    `e2b_${'0a'.repeat(20)}`,
    `eyJ${letters(20)}.${letters(30)}.${letters(20)}`,
    `${edge('BEGIN', 'PRIVATE')}\n${letters(64)}\n${edge('END', 'PRIVATE')}`,
    // One that was cut before its end.
    `${edge('BEGIN', 'RSA PRIVATE')}\n${letters(64)}`,
  ];

  for (const key of keys) assert.equal(redactSecrets(`before ${key}`), 'before [redacted]');
});

test('the value after a word that announces a secret is taken out, and ordinary text stays', () => {
  assert.equal(redactSecrets('password=hunter2hunter2 next'), 'password=[redacted] next');
  assert.equal(redactSecrets('{"api_key": "abcdef123"}'), '{"api_key": "[redacted]"}');
  assert.equal(
    redactSecrets(String.raw`{"args":"{\"token\":\"abcdef123\"}"}`),
    String.raw`{"args":"{\"token\":\"[redacted]\"}"}`,
  );
  assert.equal(redactSecrets('Authorization: Bearer abcdefghijkl123'), 'Authorization: Bearer [redacted]');

  for (const name of ['STRIPE_SECRET_KEY', 'SECRET_KEY_BASE', 'ENCRYPTION_KEY', 'jwt_signing_key', 'TOKEN_SECRET'])
    assert.equal(redactSecrets(`${name}=hunter2hunter2`), `${name}=[redacted]`);

  assert.equal(
    redactSecrets('DATABASE_URL=postgres://admin:hunter2@db.test:5432/app'),
    'DATABASE_URL=postgres://admin:[redacted]@db.test:5432/app',
  );

  for (const text of [
    'export TOKEN=$OTHER_TOKEN',
    'max_tokens: 8000, input_tokens: 123456, token_count: 123456',
    'postgres://admin:$PASSWORD@db.test, http://localhost:3000/a@b, https://github.com/@octo',
    'primary_key: customer_id, keyboard: qwertyuiop',
    'The token was refused; ask for a new password.',
  ])
    assert.equal(redactSecrets(text), text);
});
