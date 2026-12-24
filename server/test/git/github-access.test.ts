import assert from 'node:assert/strict';
import test from 'node:test';

import { branchSuffix } from '../../src/git/repos.ts';
import { createSession, getSession, gitServer, send, settled } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, model, storedText, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';
import { DockerCommand } from '../support/sandbox-tools.ts';

test('a session whose first clone fails still starts, and the agent can clone the repository', async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', 'hello');
  const asked = Promise.withResolvers<void>();

  const answer = fake.handle.bind(fake);

  fake.handle = async (request) => {
    const response = await answer(request);

    if (new URL(request.url).pathname.startsWith('/octo/late')) asked.resolve();

    return response;
  };

  await using server = await gitServer(fake);
  const { api } = server;
  const url = 'https://github.com/octo/late';

  const session = await createSession(api, url);
  assert.deepEqual(
    session.repos.map((repo) => repo.url),
    [url],
  );
  // Once GitHub has said there is no such repository, the first clone can only fail.
  await asked.promise;
  await fake.repo('octo', 'late');
  const cloned = await server.agent(session.id, 'git_clone', { url });
  assert.equal(cloned?.isError, false, cloned?.output);
  assert.equal(await sandboxFile(session.workspace.id, 'late/README'), 'hello\n');
  assert.equal((await getSession(api, session.id)).repos.length, 1);
});

test(
  'git and gh act as the App for the base repository owner, and the token never enters the sandbox',
  { timeout: 180_000 },
  async () => {
    const fake = await FakeGitHub.create();
    await fake.repo('octo', 'hello', { private: true });
    await fake.repo('else', 'public');
    await fake.repo('else', 'secret', { private: true });
    const bodies: string[] = [];
    await using server = await gitServer(fake, [], bodies);
    const { api } = server;

    const session = await createSession(api, 'https://github.com/Octo/Hello.git');
    const workspace = session.workspace.id;
    assert.deepEqual(session.repos, [{ url: 'https://github.com/octo/hello', path: 'hello', base: true }]);
    await waitFor(() => sandboxFile(workspace, 'hello/README'));

    const shell = async (script: string) => {
      const { code, output } = await sandboxRun(workspace, script);
      assert.equal(code, 0, output);

      return output.trim();
    };

    // The bot is the author, and the signed-in account is credited by the hook. This sandbox mounts /workspace
    // noexec, so Git skips the hook here; git-repos.test.ts runs it.
    assert.equal(
      await shell('git -C hello config user.name; git -C hello config user.email; git -C hello remote get-url origin'),
      'cloud-swe[bot]\n332717987+cloud-swe[bot]@users.noreply.github.com\nhttps://github.com/octo/hello',
    );
    assert.match(
      (await sandboxFile(workspace, 'hello/.git/hooks/prepare-commit-msg')) ?? '',
      /Octo Cat <42\+octo@users\.noreply\.github\.com>/,
    );

    const branch = `cloud-swe/work-${branchSuffix(session.id)}`;

    // Over 1 MiB, git sends a bare flush-pkt first to find out whether the server wants credentials.
    const tip = await shell(
      `cd hello && head -c 2500000 /dev/urandom > big.bin && git add . && git commit -qm big && git push -q origin HEAD:${branch} && git rev-parse HEAD`,
    );

    assert.equal(await fake.sha('octo', 'hello', branch), tip.split('\n').at(-1));
    await shell(`cd hello && git push -q origin :${branch}`);
    assert.equal(await fake.sha('octo', 'hello', branch), undefined);

    const gh = await server.agent(session.id, 'bash', {
      command:
        "gh api repos/octo/hello/git/ref/heads/main --jq .object.sha; gh api graphql -f query='{viewer{login}}' --jq .data.viewer.login",
    });

    assert.equal(gh?.isError, false, gh?.output);
    assert.ok(gh.output.includes((await fake.sha('octo', 'hello', 'main')) ?? '-'), gh.output);
    assert.match(gh.output, /cloud-swe\[bot\]/);

    // Another account's public repository clones either way, and its private one is refused with the reason.
    await shell('git clone -q https://github.com/else/public plain');
    const open = await server.agent(session.id, 'git_clone', { url: 'https://github.com/else/public' });
    assert.equal(open?.isError, false, open?.output);
    const closed = await server.agent(session.id, 'git_clone', { url: 'https://github.com/else/secret' });
    assert.equal(closed?.isError, true);
    assert.match(closed.output, /acts on GitHub for octo, so it reaches every public repository/);
    assert.deepEqual(
      (await getSession(api, session.id)).repos.map(({ path }) => path),
      ['hello', 'public'],
    );

    // One token served everything, and it is in no file, stored record or model request.
    assert.deepEqual(
      fake.minted.map(({ owner }) => owner),
      ['octo'],
    );
    assert.equal(await shell('grep -rl ghs_fake "$HOME" /tmp || echo none'), 'none');
    const stored = await storedText(server.dataDir);
    assert.ok(stored.includes('https://github.com/octo/hello'), 'the scan reads the stored records');

    for (const text of [stored, ...bodies]) assert.ok(!text.includes('ghs_fake'));
  },
);

test('a command that outlives its GitHub token gets a new one from the keep-alive, so its push still works', async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', 'hello');
  // Renewed 15 minutes before it expires, so 5 seconds in.
  fake.tokenLifeMs = 15 * 60_000 + 5000;
  const calls: Call[][] = [];
  const bodies: string[] = [];
  await using server = await gitServer(fake, calls, bodies, { KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { api } = server;

  const session = await createSession(api, 'https://github.com/octo/hello');
  const workspace = session.workspace.id;
  await waitFor(() => sandboxFile(workspace, 'hello/README'));
  const branch = `cloud-swe/long-${branchSuffix(session.id)}`;
  // Only the renewed token works here: the first is refused before the push starts.
  const push = `until git push -q origin HEAD:${branch}; do sleep 0.2; done`;
  const command = `touch started; until [ -f go ]; do sleep 0.2; done; cd hello; ${push}; printf after-the-hour`;
  calls.push([{ id: 'long', name: 'bash', arguments: { command } }]);
  await send(api, session.id, 'Work for a long time');
  await waitFor(() => sandboxFile(workspace, 'started'));
  const [first] = fake.minted;
  assert.ok(first);
  fake.expired.add(first.token);
  await sandboxRun(workspace, 'touch go');

  await settled(api, session.id);
  const result = toolResults(bodies.at(-1) ?? '').at(-1);
  assert.match(result?.output ?? '', /after-the-hour/);
  assert.ok(await fake.sha('octo', 'hello', branch));
  assert.ok(fake.minted.length > 1);
});

test("a subagent reads what its parent does on GitHub, but can't push, not even with the user's own token", async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', 'hello', { private: true });
  const asked = { parent: 0, child: [] as string[] };

  const work = [
    'until [ -f hello/README ]; do sleep 0.2; done',
    'gh api repos/octo/hello/git/ref/heads/main --jq .object.sha',
    'echo "own=${GITHUB_TOKEN-none}"',
    'git -C hello push origin HEAD:refs/heads/sneaky; echo "push=$?"',
  ].join('; ');

  const answer = (body: string) => {
    if (body.includes('"name":"delegate_task"')) {
      const task = call('delegate_task', { title: 'Try it', task: 'Push something', wait: true });

      return modelAnswer(model.id, asked.parent++ === 0 ? [task] : []);
    }

    return modelAnswer(model.id, asked.child.push(body) === 1 ? [call('bash', { command: work })] : []);
  };

  await using server = await gitServer(Object.assign(fake, { answer }));
  const { api } = server;
  await api('/v1/environments/dev', 'PUT', {});
  await api('/v1/environments/dev/variables/GITHUB_TOKEN', 'PUT', { value: 'the-users-own' });

  const session = await createSession(api, 'https://github.com/octo/hello', 'base', 'dev');
  await send(api, session.id, 'Ask a subagent');
  await settled(api, session.id);

  const output = toolResults(asked.child[1] ?? '').at(-1)?.output ?? '';
  assert.ok(output.includes((await fake.sha('octo', 'hello', 'main')) ?? '-'), output);
  assert.match(output, /own=none/);
  assert.match(output, /403[^]*push=128/);
  assert.equal(await fake.sha('octo', 'hello', 'sneaky'), undefined);

  // The parent's own sandbox still pushes.
  const pushed = await sandboxRun(session.workspace.id, 'git -C hello push -q origin HEAD:refs/heads/open');
  assert.equal(pushed.code, 0, pushed.output);
  assert.deepEqual(fake.minted.map(({ readOnly }) => readOnly).toSorted(), [false, true]);
});

test('a git_clone that fails before its command runs registers nothing', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();

  // Once the model has asked for the clone, the sandbox stops answering.
  rig.setIntercept(() => (rig.bodies.length > 0 ? new Response('unavailable', { status: 503 }) : undefined));
  const clone = () => call('git_clone', { url: 'https://github.com/octo/other' });
  await rig.run(session.id, 'Clone other', clone());

  assert.equal(rig.lastResult()?.isError, true);
  assert.deepEqual((await rig.session(session.id)).repos, []);

  // A session's list of repositories holds 50.
  rig.setIntercept(() => undefined);
  const listed = Array.from({ length: 50 }, (_, n) => ({ url: `https://github.com/octo/r${n}`, path: `r${n}` }));
  rig.store(session.id).saveRepos({ baseUrl: 'https://github.com/octo/r0', repos: listed });
  await rig.run(session.id, 'Clone another', clone());
  const refused = rig.lastResult();
  assert.equal(refused?.isError, true);
  assert.match(refused.output, /Too many repositories/);
  assert.equal((await rig.session(session.id)).repos.length, 50);
});

test('a replayed git_clone reattaches to its command, so a sync failing then cannot take back a clone that ran', async () => {
  await using rig = await lifecycleRig();
  const down = () => new Response('sandbox unavailable', { status: 503 });
  let phase: 'first' | 'outage' | 'replay' = 'first';

  const session = await rig.create();
  const workspace = session.workspace.id;
  const url = 'https://github.com/octo/hello';

  // A checkout that already exists: the clone command skips the clone itself and exits 0, with no GitHub to reach.
  assert.equal((await sandboxRun(workspace, 'git init -q hello')).code, 0);

  rig.setIntercept((r) => {
    if (!r.path.includes(workspace)) return undefined;

    // The command is dispatched, and from then on the server can't read how it went.
    if (phase === 'first' && r.path.endsWith('/commands')) phase = 'outage';
    else if (phase === 'outage') return down();

    // After the restart the sandbox answers again, except where a fresh command would be prepared.
    return phase === 'replay' && r.path.endsWith('/headers') ? down() : undefined;
  });

  const before = rig.dispatches().length;
  await rig.accepted(await rig.send(session.id, 'Clone hello', undefined, call('git_clone', { url })));
  await waitFor(() => (phase === 'outage' ? true : undefined));

  await rig.restart(async () => {
    phase = 'replay';
  });
  await rig.settled(session.id);

  const result = rig.lastResult();
  assert.match(result?.output ?? '', /^Cloned https:\/\/github\.com\/octo\/hello into hello\./);
  assert.equal(result?.isError, false);
  assert.deepEqual(
    (await rig.session(session.id)).repos.map((repo) => repo.url),
    [url],
  );
  assert.equal(rig.dispatches().length, before + 1, 'the replay never ran the command again');
  const { command } = DockerCommand.parse(JSON.parse(rig.dispatches().at(-1)?.body ?? ''));
  assert.match(command, /"timeoutSeconds":600\b/, 'a clone is stopped after ten minutes');
});
