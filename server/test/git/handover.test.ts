import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { branchSuffix } from '../../src/git/repos.ts';
import { createSession, getSession, gitServer } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { waitFor } from '../support/rig.ts';
import { sandboxFetch, sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

const REPO = 'https://github.com/octo/hello';

/** A chat on a repository, and a shell in it. */
async function onRepository() {
  const github = await FakeGitHub.create();
  await github.repo('octo', 'hello');
  const server = await gitServer(github);
  const { id, workspace } = await createSession(server.api, REPO);
  await waitFor(() => sandboxFile(workspace.id, 'hello/README'));

  const shellIn = (sandbox: string) => async (script: string) => {
    const { code, output } = await sandboxRun(sandbox, `cd hello && ${script}`);
    assert.equal(code, 0, output);

    return output.trim();
  };

  return {
    github,
    server,
    id,
    shell: shellIn(workspace.id),
    shellIn,
    /** Gives a task to a subagent that does nothing by itself, and waits until its clone is there. */
    async delegate(title: string) {
      const made = await server.agent(id, 'delegate_task', { title, task: 'Wait for me', wait: true });
      assert.equal(made?.isError, false, made?.output);
      const listed = ListSessionsResponse.parse(await (await server.api('/v1/sessions')).json());
      const child = listed.sessions.find((session) => session.title === title)?.id;
      assert.ok(child);
      const { workspace: sandbox } = await getSession(server.api, child);
      await waitFor(() => sandboxFile(sandbox.id, 'hello/README'));

      return { child, sandbox: sandbox.id, output: made.output, shell: shellIn(sandbox.id) };
    },
    pull: (session: string) => server.agent(id, 'pull_subagent_commits', { session }),
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

const commit = (file: string, message = file) =>
  `echo ${file} > ${file} && git add ${file} && git commit -qm '${message}' 2>/dev/null && git rev-parse HEAD`;

test("a subagent starts from its parent's last commit, and its own commits come back as a branch", async () => {
  await using rig = await onRepository();
  const { github, shell } = rig;

  // GitHub had this commit, and has it no more: the clone still remembers the branch it was on.
  const base = await shell(
    `git switch -qc cloud-swe/merged && ${commit('merged')} && git push -q origin cloud-swe/merged`,
  );
  await shell('git push -q https://github.com/octo/hello :cloud-swe/merged');
  await shell(`${commit('local')} && echo draft > draft`);
  const start = await shell('git rev-parse HEAD');

  const { child, output, shell: inChild } = await rig.delegate('Fix the login!');
  const branch = `subagent/fix-the-login-${branchSuffix(child)}`;
  assert.match(output, /didn't get your uncommitted changes/);
  assert.equal(
    await inChild('git rev-parse HEAD && git branch --show-current && ls'),
    `${start}\n${branch}\nREADME\nlocal\nmerged`,
  );
  assert.equal(await inChild('git rev-parse HEAD~1'), base);

  const none = await rig.pull(child);
  assert.deepEqual([none?.isError, none?.output], [false, `Subagent ${child} has committed nothing.`]);

  // It builds on what was pushed to GitHub meanwhile, which its parent has not seen.
  await github.advance('octo', 'hello', 'main', 'newer', 'newer\n');
  await inChild(
    `git pull -q --no-rebase --no-edit origin main 2>/dev/null && ${commit('fix', 'Fix it')} && echo more > README`,
  );
  const first = await rig.pull(child);
  assert.equal(first?.isError, false, first?.output);
  assert.match(first.output, new RegExp(`on the branch ${branch} in hello\\. It also has changes that it did not`));
  assert.match(first.output, /^[0-9a-f]+ Fix it$/m);
  assert.equal(await shell(`git show ${branch}:fix`), 'fix');
  // Nothing is merged, and the parent's own changes are as they were.
  assert.equal(await shell('git rev-parse HEAD && cat draft'), `${start}\ndraft`);

  // Later commits come too, also when they replace the ones before.
  const amended = await inChild("git commit -q --amend -m 'Fix it well' 2>/dev/null && git rev-parse HEAD");
  assert.match((await rig.pull(child))?.output ?? '', /Fix it well/);
  assert.equal(await shell(`git rev-parse ${branch}`), amended);

  // Its parent has the branch checked out: the commits don't change under it.
  await shell(`git stash -qu && git switch -q ${branch}`);
  await inChild(commit('late'));
  const refused = await rig.pull(child);
  assert.equal(refused?.isError, true);
  assert.match(refused.output, /could not be loaded into hello[^]*refusing to fetch into/);
  assert.equal(await shell('ls -A ../.cloud-swe | grep -c bundle || true'), '0');
});

test('a subagent that lost its sandbox clones the same commit again', async () => {
  await using rig = await onRepository();
  const start = await rig.shell(commit('local'));
  const { child, sandbox } = await rig.delegate('Look');

  assert.equal((await sandboxFetch(sandbox, '', { method: 'DELETE' })).status, 200);
  const cloned = await rig.server.agent(child, 'git_clone', { url: REPO });
  assert.equal(cloned?.isError, false, cloned?.output);
  const { workspace } = await getSession(rig.server.api, child);
  assert.notEqual(workspace.id, sandbox);
  assert.equal(await rig.shellIn(workspace.id)('git rev-parse HEAD'), start);
});
