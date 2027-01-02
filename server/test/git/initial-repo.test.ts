import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse, ListSessionsResponse } from '@cloud-swe/protocol';

import { createSession, gitServer, send, settled } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, model, refusal, waitFor } from '../support/rig.ts';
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

test("an agent's first command waits for the clone, and finds the repository with its instructions", async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', 'app');
  await fake.advance('octo', 'app', 'main', 'AGENTS.md', 'Use tabs.');
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const answer = fake.handle.bind(fake);

  fake.handle = async (request) => {
    if (new URL(request.url).pathname.startsWith('/octo/app')) {
      asked.resolve();
      await gate.promise;
    }

    return answer(request);
  };

  const bodies: string[] = [];
  const calls: Call[][] = [[call('bash', { command: 'cd ~/app && cat README' })]];
  await using server = await gitServer(fake, calls, bodies);

  try {
    const created = await server.api('/v1/sessions', 'POST', {
      operationId: crypto.randomUUID(),
      model,
      repo: { url: 'https://github.com/octo/app' },
    });

    const { id } = CreateSessionResponse.parse(await created.json()).session;
    await send(server.api, id, 'Go');
    await asked.promise;
    await waitFor(() => bodies.length === 1, Boolean);
    // oxlint-disable-next-line tests/no-real-time-wait -- quiet period proving the command neither runs nor fails.
    await setTimeout(500);
    assert.equal(bodies.length, 1);

    gate.resolve();
    await settled(server.api, id);
    assert.deepEqual(
      toolResults(bodies[1] ?? '').map(({ output, isError }) => ({ output: output.trim(), isError })),
      [{ output: 'hello', isError: false }],
    );
    assert.match(bodies[1] ?? '', /Use tabs/);
  } finally {
    gate.resolve();
  }
});
