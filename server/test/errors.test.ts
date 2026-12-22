/**
 * Path: server/test/errors.test.ts
 * Used by: bun run test.
 * Purpose: Every API error code answers with an error status and a complete, valid message; a logged fault carries its error class and session, never its raw error message.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, ApiErrorCode } from '@cloud-swe/protocol';

import { apiError, logFault } from '../src/errors.ts';

test('every API error code answers with an error status and a complete, valid message', async () => {
  for (const code of ApiErrorCode.options) {
    const response = apiError(code, { limit: 4 });
    const { error } = ApiError.parse(await response.json());

    assert.ok(response.status >= 400 && response.status < 600, code);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0, code);
    assert.doesNotMatch(error.message, /[{}]/, code);
  }

  const limit = ApiError.parse(await apiError('sandbox_limit_reached', { limit: 4 }).json());

  assert.match(limit.error.message, /limit of 4 running/);
});

test('a fault logs one line of JSON with its class and session, never its message', (t) => {
  const error = t.mock.method(console, 'error', () => {});

  logFault('Sandbox replacement failed', new TypeError('token sk-secret leaked'), 'session-1');

  assert.deepEqual(
    error.mock.calls.map((call) => call.arguments),
    [['{"message":"Sandbox replacement failed","error":"TypeError","sessionId":"session-1"}']],
  );
});
