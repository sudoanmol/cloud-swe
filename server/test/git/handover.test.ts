import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { GITHUB_TOKEN_MARGIN_MS } from '../../src/account/github.ts';
import { branchSuffix } from '../../src/git/repos.ts';
import { createSession, getSession, gitServer } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { type Call, waitFor } from '../support/rig.ts';
import { sandboxFetch, sandboxFile, sandboxRun, wakeSandbox } from '../support/sandbox-reader.ts';

const REPO = 'https://github.com/octo/hello';

/** A chat on a repository, and a shell in it. Its subagents have sandboxes of their own. */
async function onRepository(settings?: Record<string, string>, tokenLifeMs?: number) {
  const github = await FakeGitHub.create();
  github.tokenLifeMs = tokenLifeMs ?? github.tokenLifeMs;
  await github.repo('octo', 'hello');
  const calls: Call[][] = [];
  const bodies: string[] = [];
  const server = await gitServer(github, calls, bodies, settings);
  const { id, workspace } = await createSession(server.api, REPO);
  await waitFor(() => sandboxFile(workspace.id, 'hello/README'));

  // A subagent's sandbox sleeps once its commits were taken.
  const shellIn = (sandbox: string) => async (script: string) => {
    await wakeSandbox(sandbox);
    const { code, output } = await sandboxRun(sandbox, `cd hello && ${script}`);
    assert.equal(code, 0, output);

    return output.trim();
  };

  return {
    github,
    server,
    id,
    calls,
    bodies,
    sandbox: workspace.id,
    shell: shellIn(workspace.id),
    shellIn,
    /** Gives a task to a subagent that does nothing by itself, and waits until its clone is there. */
    async delegate(title: string) {
      const task = { title, task: 'Wait for me', isolation: 'sandbox', wait: true };
      const made = await server.agent(id, 'delegate_task', task);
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
  assert.match(output, /these changes of yours aren't there: draft\.$/);
  assert.equal(
    await inChild('git rev-parse HEAD && git branch --show-current && ls'),
    `${start}\n${branch}\nREADME\nlocal\nmerged`,
  );
  assert.equal(await inChild('git rev-parse HEAD~1'), base);

  const none = await rig.pull(child);
  assert.deepEqual([none?.isError, none?.output], [false, `Subagent ${child} has committed nothing new in hello.`]);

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

  // The subagent went back to the default branch, and its shell prints a greeting. Its branch still counts.
  await inChild("git stash -q && git switch -q --detach origin/HEAD && echo 'echo welcome' >> ~/.bash_profile");
  assert.match((await rig.pull(child))?.output ?? '', /Fix it well/);
  // It started another history, which shares nothing with its parent's.
  await inChild(`git switch -q --orphan fresh && ${commit('alone')}`);
  const alone = await rig.pull(child);
  assert.match(alone?.output ?? '', /commits on other branches that aren't in it: 2\.[^]* alone$/);
  await inChild(`git switch -q ${branch}`);

  // Its parent has the branch checked out: the commits don't change under it.
  await shell(`git stash -qu && git switch -q ${branch}`);
  await inChild(commit('late'));
  const refused = await rig.pull(child);
  assert.equal(refused?.isError, true);
  assert.match(refused.output, /could not be loaded into hello[^]*refusing to fetch into/);
  assert.equal(await shell('ls -A ../.cloud-swe | grep -c bundle || true'), '0');
});

test('a subagent that lost its sandbox clones its commit again when GitHub has it, and is told when it has not', async () => {
  await using rig = await onRepository();
  const start = await rig.shell(
    `git switch -qc cloud-swe/open && ${commit('local')} && git push -q origin cloud-swe/open`,
  );
  const pushed = await rig.delegate('Pushed');
  await rig.shell('git push -q https://github.com/octo/hello :cloud-swe/open');
  const unpushed = await rig.shell(commit('unpushed'));
  const local = await rig.delegate('Local');

  const cloneAgain = async ({ child, sandbox }: typeof pushed) => {
    assert.equal((await sandboxFetch(sandbox, '', { method: 'DELETE' })).status, 200);
    const cloned = await rig.server.agent(child, 'git_clone', { url: REPO });
    assert.equal(cloned?.isError, false, cloned?.output);
    const { workspace } = await getSession(rig.server.api, child);
    assert.notEqual(workspace.id, sandbox);
    const at = await rig.shellIn(workspace.id)('git branch --show-current && git rev-parse HEAD origin/HEAD');

    return { said: cloned.output, at: at.split('\n') };
  };

  // GitHub still gives a commit by its ID when the branch is gone.
  const same = await cloneAgain(pushed);
  assert.deepEqual(same.at.slice(0, 2), [`subagent/pushed-${branchSuffix(pushed.child)}`, start]);
  assert.doesNotMatch(same.said, /isn't at GitHub/);

  const other = await cloneAgain(local);
  assert.equal(other.at[0], `subagent/local-${branchSuffix(local.child)}`);
  assert.equal(other.at[1], other.at[2]);
  assert.match(other.said, new RegExp(`${unpushed}, isn't at GitHub, so this is its default branch`));
});

test("a subagent's commits come back also when its parent lost the one it began at", async () => {
  await using rig = await onRepository();
  await rig.shell(commit('local'));
  const { child, shell: inChild } = await rig.delegate('Look');
  await inChild(commit('fix'));

  assert.equal((await sandboxFetch(rig.sandbox, '', { method: 'DELETE' })).status, 200);
  const cloned = await rig.server.agent(rig.id, 'git_clone', { url: REPO });
  assert.equal(cloned?.isError, false, cloned?.output);
  const pulled = await rig.pull(child);
  assert.equal(pulled?.isError, false, pulled?.output);
  assert.match(pulled.output, / fix\n[0-9a-f]+ local$/m);
});

test('only the chat above a subagent gets its commits', async () => {
  await using rig = await onRepository();
  const { child } = await rig.delegate('Look');
  const { id: other } = await createSession(rig.server.api, REPO);
  const refused = await rig.server.agent(other, 'pull_subagent_commits', { session: child });
  assert.equal(refused?.isError, true);
  assert.match(refused.output, new RegExp(`You have no subagent ${child}`));
  const own = await rig.server.agent(child, 'pull_subagent_commits', { session: child });
  assert.equal(own?.isError, true);
  assert.match(own.output, /no tool|unknown|not available/i);
});

test('commits too large to hand over are refused', async () => {
  await using rig = await onRepository();
  const { child, shell: inChild } = await rig.delegate('Look');
  await inChild('head -c 68000000 /dev/urandom > large && git add large && git commit -qm large 2>/dev/null');
  const tooLarge = await rig.pull(child);
  assert.equal(tooLarge?.isError, true);
  assert.match(tooLarge.output, /more than 64 MiB, too much to hand over/);
});

test("a subagent's commits come back alone when its parent's own are too large to go along", async () => {
  await using rig = await onRepository();
  await rig.shell('head -c 68000000 /dev/urandom > large && git add large && git commit -qm large 2>/dev/null');
  const { child, shell: inChild } = await rig.delegate('Look');
  await inChild(commit('fix'));
  const pulled = await rig.pull(child);
  assert.equal(pulled?.isError, false, pulled?.output);
  assert.match(pulled.output, /\n[0-9a-f]+ fix\n 1 file changed/);
});

test("a pull renews its chat's access to GitHub first, which may have ended while the sandbox slept", async () => {
  await using rig = await onRepository({}, GITHUB_TOKEN_MARGIN_MS + 2000);
  const { github } = rig;
  const { child, shell: inChild } = await rig.delegate('Look');
  // The subagent builds on a commit that its parent has to get from GitHub.
  await github.advance('octo', 'hello', 'main', 'newer', 'newer\n');
  await inChild(`git pull -q --no-rebase --no-edit origin main 2>/dev/null && ${commit('fix')}`);

  for (const { token, readOnly } of github.minted) if (!readOnly) github.expired.add(token);
  await setTimeout(2000);
  await sandboxFetch(rig.sandbox, '/stop', { method: 'POST', body: '{}' });
  const pulled = await rig.pull(child);
  assert.equal(pulled?.isError, false, pulled?.output);
  assert.match(pulled.output, / fix$/m);
});

test('a stop ends a pull whose packing takes long, and the next one gets the commits', async () => {
  await using rig = await onRepository();
  const { child, sandbox, shell: inChild } = await rig.delegate('Look');
  await inChild(commit('fix'));
  // To say what changed, Git puts a file whose time is new through this filter, which takes its time.
  await inChild(
    "echo '* filter=slow' > .git/info/attributes && git config filter.slow.clean 'touch ../packing; sleep 30; cat' && touch README",
  );
  const pulling = rig.pull(child);
  await waitFor(() => sandboxFile(sandbox, 'packing'));

  const { run, activeConversationId } = await getSession(rig.server.api, rig.id);
  assert.ok('runId' in run && run.runId);
  const asked = Date.now();
  await rig.server.api(`/v1/sessions/${rig.id}/conversations/${activeConversationId}/cancel`, 'POST', {
    operationId: crypto.randomUUID(),
    runId: run.runId,
  });
  await pulling;
  assert.ok(Date.now() - asked < 10_000, 'the stop did not wait for the packing');
  assert.equal((await getSession(rig.server.api, rig.id)).run.kind, 'cancelled');

  await inChild('rm .git/info/attributes');
  assert.match((await rig.pull(child))?.output ?? '', / fix$/m);
});
