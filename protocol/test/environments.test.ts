/**
 * Path: protocol/test/environments.test.ts
 * Used by: bun run test.
 * Purpose: Security validation contracts for secret names, host allowlists, header tokens, control characters and write-only client views.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AnswerSecretRequest,
  EnvironmentName,
  EnvironmentView,
  fitsHeader,
  HeaderFormat,
  HeaderName,
  KeyHeaderName,
  NetworkAccess,
  headerValue,
  Hostname,
  NetworkSecretValue,
  SecretName,
  SecretRequest,
  StoredEnvironment,
  VariableValue,
} from '../src/environments.ts';

const ok = (schema: { safeParse: (value: string) => { success: boolean } }, value: string) =>
  schema.safeParse(value).success;

test('environment names are short lowercase slugs', () => {
  for (const name of ['dev', 'prod-2', '0', 'a'.repeat(40)]) assert.ok(ok(EnvironmentName, name), name);

  for (const name of ['', '-dev', 'Dev', 'dev_1', 'a'.repeat(41), 'has space', '../x']) {
    assert.equal(ok(EnvironmentName, name), false, name);
  }
});

test('secret names reject platform and shell reserved names', () => {
  for (const name of ['DATABASE_URL', '_x', 'a1', 'A'.repeat(128)]) assert.ok(ok(SecretName, name), name);

  for (const name of [
    '',
    '1X',
    'A-B',
    'A'.repeat(129),
    'CLOUD_SWE_TOKEN',
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'PWD',
    'NODE_EXTRA_CA_CERTS',
    'REQUESTS_CA_BUNDLE',
    'SSL_CERT_FILE',
    'HTTPLIB2_CA_CERTS',
    'DENO_CERT',
    'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  ]) {
    assert.equal(ok(SecretName, name), false, name);
  }
});

test('hosts are lowercase DNS names, never IPs, ports, wildcards, localhost or excluded hosts, and must be 1 to 8 unique', () => {
  for (const host of [
    'api.openai.com',
    'api.anthropic.com',
    'a.b',
    'x-1.example.co.uk',
    'notgithub.com',
    `${'a.'.repeat(62)}comm`,
  ]) {
    assert.ok(ok(Hostname, host), host);
  }

  for (const host of [
    '',
    'localhost',
    'app.localhost',
    'example',
    'API.openai.com',
    '127.0.0.1',
    '[::1]',
    '::1',
    'api.openai.com:443',
    '*.openai.com',
    'api..com',
    '-a.com',
    'a-.com',
    'api.openai.com.',
    'https://api.openai.com',
    `${'a'.repeat(64)}.com`,
    `${'a.'.repeat(63)}com`,
    'github.com',
    'gist.github.com',
    'raw.githubusercontent.com',
    'api.e2b.app',
    '3000-sandbox.e2b.app',
    'registry.npmjs.org',
    'pypi.org',
    'files.pythonhosted.org',
    'index.crates.io',
    'proxy.golang.org',
    'jsr.io',
    'npm.jsr.io',
  ]) {
    assert.equal(ok(Hostname, host), false, host);
  }

  for (const hosts of [[], ['api.openai.com', 'api.openai.com'], Array.from({ length: 9 }, (_, i) => `h${i}.com`)]) {
    assert.equal(NetworkAccess.safeParse({ hosts }).success, false);
  }
});

test('header names are RFC 7230 tokens, and an agent may only name one made for keys', () => {
  for (const header of ['Authorization', 'x-api-key', 'X-Figma-Token', 'X-Auth-Token', 'PRIVATE-TOKEN'])
    assert.ok(ok(KeyHeaderName, header), header);

  // Servers send these back or store them, which would show the key to the agent.
  for (const header of [
    'Origin',
    'X-Request-Id',
    'User-Agent',
    'Idempotency-Key',
    'Sec-WebSocket-Key',
    'x-amz-meta-key',
    'X-Goog-Meta-Auth',
    'X-Bz-Info-key',
    'X-Object-Meta-Token',
  ])
    assert.equal(ok(KeyHeaderName, header), false, header);

  for (const header of ['', 'a b', 'x:y', 'a'.repeat(65), 'x\r\ny'])
    assert.equal(ok(HeaderName, header), false, header);
});

test("a format names the key once, and the whole header is what the platform's provider can carry", () => {
  for (const format of ['{key}', 'Bearer {key}', 'Basic {base64}']) assert.ok(ok(HeaderFormat, format), format);

  for (const format of [
    '',
    'Bearer',
    '{key} {key}',
    '{key}{base64}',
    'é {key}',
    `${'a'.repeat(60)}{key}`,
    'Bearer {key}${e2b.secrets.}',
  ])
    assert.equal(ok(HeaderFormat, format), false, format);

  const secret = { value: 'user:p$&ss', header: 'Authorization' };
  assert.equal(headerValue(secret), 'Bearer user:p$&ss');
  assert.equal(headerValue({ ...secret, header: 'X-Api-Key' }), 'user:p$&ss');
  assert.equal(headerValue({ ...secret, format: 'Basic {base64}' }), `Basic ${btoa('user:p$&ss')}`);

  const fits = (value: string, format?: string) => fitsHeader({ value, header: 'Authorization', format });

  assert.ok(fits('a'.repeat(2048), '{key}'));
  assert.equal(fits('a'.repeat(2048)), false, 'Bearer counts too');
  assert.equal(fits('clé'), false, 'a header is plain text');
  assert.equal(fits('sk-${e2b.secrets.OTHER}'), false, 'the provider would fill it in');
  assert.ok(fits('user:clé', 'Basic {base64}'));
});

test('values enforce UTF-8 byte bounds and reject NUL, and network values reject CR and LF', () => {
  assert.ok(ok(VariableValue, ''));
  assert.ok(ok(VariableValue, 'multi\nline'));
  assert.ok(ok(VariableValue, 'é'.repeat(2048)));
  assert.equal(ok(VariableValue, 'é'.repeat(2049)), false);
  assert.equal(ok(VariableValue, 'a\0b'), false);

  assert.ok(ok(NetworkSecretValue, 'sk-test'));

  for (const value of ['', 'a\rb', 'a\nb', 'a\0b', 'a'.repeat(2049)]) {
    assert.equal(ok(NetworkSecretValue, value), false, JSON.stringify(value.slice(0, 8)));
  }
});

test('client views and secret requests never carry secret values or placeholders', () => {
  const now = new Date().toISOString();
  const placeholder = `cloudswe_ph_OPENAI_API_KEY_${'0'.repeat(32)}`;

  const stored = StoredEnvironment.parse({
    name: 'dev',
    variables: { DATABASE_URL: { value: 'postgres://x', updatedAt: now, updatedBy: { kind: 'client' } } },
    networkSecrets: {
      OPENAI_API_KEY: {
        value: 'sk-real',
        placeholder,
        hosts: ['api.openai.com'],
        header: 'Authorization',
        updatedAt: now,
      },
    },
    receipts: {},
    createdAt: now,
    updatedAt: now,
  });

  const view = {
    name: stored.name,
    variables: stored.variables,
    networkSecrets: {
      OPENAI_API_KEY: {
        hosts: ['api.openai.com'],
        header: 'Authorization',
        format: 'Bearer {key}',
        updatedAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
  };

  assert.ok(EnvironmentView.safeParse(view).success);

  for (const leak of [{ value: 'sk-real' }, { placeholder }]) {
    const networkSecrets = { OPENAI_API_KEY: { ...view.networkSecrets.OPENAI_API_KEY, ...leak } };
    assert.equal(EnvironmentView.safeParse({ ...view, networkSecrets }).success, false);
  }

  const request = {
    id: crypto.randomUUID(),
    environment: 'dev',
    name: 'STRIPE_KEY',
    hosts: ['api.stripe.com'],
    header: 'Authorization',
    format: 'Bearer {key}',
    reason: 'To run the billing tests',
    state: 'pending',
    createdAt: now,
  };

  assert.ok(SecretRequest.safeParse(request).success);
  assert.equal(SecretRequest.safeParse({ ...request, value: 'sk' }).success, false);

  for (const answer of [{ value: 'sk' }, { allow: true }, { decline: true }])
    assert.ok(AnswerSecretRequest.safeParse(answer).success, JSON.stringify(answer));

  // The hosts are the request's own: an answer can't name others.
  for (const bad of [{ value: 'sk', hosts: ['api.stripe.com'] }, { value: 'a\nb' }, { decline: false }, {}]) {
    assert.equal(AnswerSecretRequest.safeParse(bad).success, false, JSON.stringify(bad));
  }
});
