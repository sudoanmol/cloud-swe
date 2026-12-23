import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { createSession, gitServer } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { refusal, waitFor } from '../support/rig.ts';
import { sandboxFile } from '../support/sandbox-reader.ts';

test('the initial repo is registered with the session, a dot-named repo gets a usable directory, and an unusable one is refused up front', async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', '.github');
  await using server = await gitServer(fake);
  const { api } = server;

  const session = await createSession(api, 'https://github.com/octo/.github');
  assert.deepEqual(session.repos, [{ url: 'https://github.com/octo/.github', path: 'github', base: true }]);
  await waitFor(() => sandboxFile(session.workspace.id, 'github/README'));

  const refused = await api('/v1/sessions', 'POST', {
    operationId: crypto.randomUUID(),
    template: 'base',
    model: session.model,
    repo: { url: 'https://example.com/~tilde' },
  });

  assert.deepEqual(await refusal(refused), { status: 400, code: 'invalid_request' });
  const listed = ListSessionsResponse.parse(await (await api('/v1/sessions')).json());
  assert.equal(listed.sessions.length, 1, 'no half-created session is left behind');
});
