import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, ApiErrorCode } from '@cloud-swe/protocol';

import { apiError, logFault } from '../../src/lib/errors.ts';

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

test('a fault logs one line of JSON with its class and its chat, never its message', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const error = t.mock.method(console, 'error', () => {});

  logFault('Sandbox replacement failed', new TypeError('token sk-secret leaked'), { chat: 'chat-1' });

  assert.deepEqual(
    error.mock.calls.map((call) => call.arguments),
    [
      [
        '{"time":"1970-01-01T00:00:00.000Z","level":"error","event":"Sandbox replacement failed","chat":"chat-1","error":"TypeError"}',
      ],
    ],
  );
});
