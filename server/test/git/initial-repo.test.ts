import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { createSession, gitServer, send, settled } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { type Call, call, refusal, waitFor } from '../support/rig.ts';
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

test("the model gets the instructions of the chat's repository, and those of one it clones itself", async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', 'app');
  await fake.advance('octo', 'app', 'main', 'AGENTS.md', 'Use tabs.');
  const bodies: string[] = [];
  const calls: Call[][] = [];
  await using server = await gitServer(fake, calls, bodies);
  const url = 'https://github.com/octo/app';

  const chat = await createSession(server.api, url);
  await waitFor(() => server.store(chat.id).guidance().app);
  await send(server.api, chat.id, 'Go');
  await settled(server.api, chat.id);
  assert.match(bodies.at(-1) ?? '', /<project_instructions path=\\"app\/AGENTS.md\\">\\nUse tabs/);

  const empty = await createSession(server.api);
  calls.push([call('git_clone', { url })]);
  await send(server.api, empty.id, 'Clone it');
  await settled(server.api, empty.id);
  assert.doesNotMatch(bodies.at(-2) ?? '', /Use tabs/);
  assert.match(bodies.at(-1) ?? '', /Use tabs/);
});
