/**
 * Path: server/test/errors.test.ts
 * Used by: pnpm test.
 * Purpose: A logged fault carries its error class and session, never its raw error message.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { logFault } from '../src/errors.ts';

test('a fault logs one object with its class and session, never its message', (t) => {
  const error = t.mock.method(console, 'error', () => {});

  logFault('Sandbox replacement failed', new TypeError('token sk-secret leaked'), 'session-1');

  assert.deepEqual(
    error.mock.calls.map((call) => call.arguments),
    [[{ message: 'Sandbox replacement failed', error: 'TypeError', sessionId: 'session-1' }]],
  );
});
