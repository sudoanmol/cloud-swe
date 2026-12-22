/**
 * Path: server/test/initial-repo.test.ts
 * Used by: bun run test.
 * Purpose: The repo requested at creation is registered and cloned, or refused up front.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, ListSessionsResponse } from '@cloud-swe/protocol';

import { createSession, gitServer } from './git-env.ts';
import { FakeGitHub } from './github-fake.ts';
import { waitFor } from './rig.ts';
import { sandboxFile } from './sandbox-reader.ts';

test(
  'the initial repo is registered with the session, a dot-named repo gets a usable directory, and an unusable one is refused up front',
  { timeout: 120_000 },
  async () => {
    const fake = await FakeGitHub.create();
    await fake.repo('octo', '.github');
    const server = await gitServer(fake);
    const { api } = server;

    try {
      const session = await createSession(api, 'https://github.com/octo/.github');
      assert.deepEqual(session.repos, [{ url: 'https://github.com/octo/.github', path: 'github', base: true }]);
      await waitFor(() => sandboxFile(session.workspace.id, 'github/README'));

      const refused = await api('/v1/sessions', 'POST', {
        operationId: crypto.randomUUID(),
        template: 'base',
        model: session.model,
        repo: { url: 'https://example.com/~tilde' },
      });

      assert.equal(refused.status, 400);
      assert.equal(ApiError.parse(await refused.json()).error.code, 'invalid_request');
      const listed = ListSessionsResponse.parse(await (await api('/v1/sessions')).json());
      assert.equal(listed.sessions.length, 1, 'no half-created session is left behind');
    } finally {
      await server.close();
    }
  },
);
