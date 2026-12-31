import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fitsHeader,
  HeaderFormat,
  HeaderName,
  headerValue,
  KeyFormat,
  KeyHeaderName,
} from '../../src/environments/key-header.ts';

const ok = (schema: { safeParse: (value: string) => { success: boolean } }, value: string) =>
  schema.safeParse(value).success;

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
    'Proxy-Authorization',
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

  for (const format of ['', 'Bearer', '{key} {key}', '{key}{base64}', 'é {key}', `${'a'.repeat(60)}{key}`])
    assert.equal(ok(HeaderFormat, format), false, format);

  const secret = { value: 'user:p$&ss', header: 'Authorization' };
  assert.equal(headerValue(secret), 'Bearer user:p$&ss');
  assert.equal(headerValue({ ...secret, header: 'X-Api-Key' }), 'user:p$&ss');
  assert.equal(headerValue({ ...secret, format: 'Basic {base64}' }), `Basic ${btoa('user:p$&ss')}`);

  const fits = (value: string, format?: string) => fitsHeader({ value, header: 'Authorization', format });

  assert.ok(fits('a'.repeat(2048), '{key}'));
  assert.equal(fits('a'.repeat(2048)), false, 'Bearer counts too');
  assert.equal(fits('clé'), false, 'a header is plain text');
  assert.ok(fits('user:clé', 'Basic {base64}'));
});

test('an agent may not put the key where a server reads the scheme, which its error may name', () => {
  // What real APIs ask for: Linear, FCM, PagerDuty and Rails among them.
  for (const format of [
    '{key}',
    'key={key}',
    'Bearer {key}',
    'Basic {base64}',
    'Token token={key}',
    'Token token="{key}", email="a"',
  ])
    assert.ok(ok(KeyFormat, format), format);

  for (const format of ['{key} x', '{base64} x', ' {key} x', 'x{key} y', '{key}, x', '{key} '])
    assert.equal(ok(KeyFormat, format), false, format);
});
