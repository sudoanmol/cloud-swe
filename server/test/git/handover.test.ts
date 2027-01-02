import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { GITHUB_TOKEN_MARGIN_MS } from '../../src/account/github.ts';
import { branchSuffix } from '../../src/git/repos.ts';
import { createSession, getSession, gitServer } from '../support/git-env.ts';
import { FakeGitHub } from '../support/github-fake.ts';
import { isSubagents, newReport } from '../support/provider-request.ts';
import { type Call, call, waitFor } from '../support/rig.ts';
import { sandboxFetch, sandboxFile, sandboxRun, sandboxSleeps, wakeSandbox } from '../support/sandbox-reader.ts';

const REPO = 'https://github.com/octo/hello';

// More than the 64 MiB that a handover takes. Random data doesn't compress, so Git need not try.
const LARGE =
  'git config core.compression 0 && head -c 68000000 /dev/urandom > large && git add large && git commit -qm large 2>/dev/null';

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
      await sandboxSleeps(sandbox.id);

      return { child, sandbox: sandbox.id, output: made.output, shell: shellIn(sandbox.id) };
    },
    /** Has a subagent end another task, and returns its report as the parent's agent reads it. */
    async report(session: string) {
      const { length } = bodies;
      await server.agent(id, 'thread_send', { session, message: 'Report again' });

      const report = (await waitFor(() => bodies.slice(length).map(newReport).find(Boolean))) ?? '';
      // Once it has handed its work over, and then nothing else puts it to sleep.
      if (!report.includes('did not come')) await sandboxSleeps((await getSession(server.api, session)).workspace.id);

      return report;
    },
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
  assert.match(output, /It committed nothing new\.[^]*these changes of yours aren't there: draft\.$/);
  assert.equal(
    await inChild('git rev-parse HEAD && git branch --show-current && ls'),
    `${start}\n${branch}\nREADME\nlocal\nmerged`,
  );
  assert.equal(await inChild('git rev-parse HEAD~1'), base);

  // It builds on what was pushed to GitHub meanwhile, which its parent has not seen.
  await github.advance('octo', 'hello', 'main', 'newer', 'newer\n');
  await inChild(
    `git pull -q --no-rebase --no-edit origin main 2>/dev/null && ${commit('fix', 'Fix it')} && echo more > README`,
  );
  // Nothing of the parent's is touched: not its files, its index, its stash, nor what it fetched last.
  const whole = `git rev-parse HEAD && git status --porcelain && git stash list && cat draft .git/FETCH_HEAD`;
  await shell(
    'git fetch -q . main && echo kept > kept && git add kept && git stash -q -- kept && echo staged > staged && git add staged',
  );
  const before = await shell(whole);
  const first = await rig.report(child);
  assert.match(first, new RegExp(`on the branch \`${branch}\` in your clone ~/hello\\. Nothing was merged`));
  assert.match(first, /^[0-9a-f]+ Fix it$/m);
  assert.match(first, /changes that it did not commit:\n<quoted>\nREADME\n<\/quoted>$/);
  assert.equal(await shell(`git show ${branch}:fix`), 'fix');
  assert.equal(await shell(whole), before);
  await shell('git rm -qf staged');

  // Later commits come too, also when they replace the ones before.
  const amended = await inChild("git commit -q --amend -m 'Fix it well' 2>/dev/null && git rev-parse HEAD");
  assert.match(await rig.report(child), /Fix it well/);
  assert.equal(await shell(`git rev-parse ${branch}`), amended);

  // The subagent went back to the default branch, and its shell prints a greeting. Its branch still counts.
  await inChild("git stash -q && git switch -q --detach origin/HEAD && echo 'echo welcome' >> ~/.bash_profile");
  assert.match(await rig.report(child), /Fix it well/);
  // It started another history, which shares nothing with its parent's.
  await inChild(`git switch -q --orphan fresh && ${commit('alone')}`);
  assert.match(await rig.report(child), /[0-9a-f]+ alone\n[^]*commits on other branches that aren't in it: 2\.$/);
  await inChild(`git switch -q ${branch}`);
  assert.equal(await shell('ls -A ../.cloud-swe | grep -c bundle || true'), '0');
});

test("a subagent's next commits come beside a branch that its parent has open or has committed on", async () => {
  await using rig = await onRepository();
  const { shell } = rig;
  const { child, shell: inChild } = await rig.delegate('Look');
  const branch = `subagent/look-${branchSuffix(child)}`;
  const one = await inChild(commit('one'));
  await rig.report(child);
  await shell(`git worktree add -q ../look ${branch} 2>/dev/null`);

  const two = await inChild(commit('two'));
  const beside = await rig.report(child);
  assert.match(beside, new RegExp(`on the branch \`${branch}-2\`[^]*\`${branch}\` is open in a worktree`));
  assert.equal(
    await shell(`git rev-parse ${branch} ${branch}-2 && git -C ../look status --porcelain`),
    `${one}\n${two}`,
  );

  // Left alone again, it moves on.
  await shell('git worktree remove ../look');
  const three = await inChild(commit('three'));
  assert.match(await rig.report(child), new RegExp(`on the branch \`${branch}\``));
  assert.equal(await shell(`git rev-parse ${branch}`), three);

  // The parent's own commit on it isn't lost.
  const own = await shell(`git switch -q ${branch} && ${commit('own')} && git switch -q main`);
  const four = await inChild(commit('four'));
  assert.match(await rig.report(child), new RegExp(`on the branch \`${branch}-2\``));
  assert.equal(await shell(`git rev-parse ${branch} ${branch}-2`), `${own}\n${four}`);

  // What it has merged it has.
  await shell(`git merge -q --no-edit ${branch}-2 && git branch -qD ${branch}-2`);
  assert.match(await rig.report(child), /Your checkout ~\/hello has all that it committed\.$/);
  assert.equal(await shell('git branch --list "*-2"'), '');
});

test("a subagent with a sandbox of its own gets the parent's AGENTS.md as it was last committed", async () => {
  await using rig = await onRepository();
  const write = (text: string) => `echo '${text}' > AGENTS.md && git add AGENTS.md`;
  await rig.shell(`${write('Use tabs.')} && git commit -qm rules 2>/dev/null`);
  await rig.server.agent(rig.id, 'bash', { command: 'ls' });
  await rig.shell(`${write('Use spaces.')} && git commit -qm rules 2>/dev/null && ${write('Not decided yet.')}`);
  const { length } = rig.bodies;
  await rig.delegate('Look');
  const first = rig.bodies.slice(length).find(isSubagents) ?? '';
  assert.match(first, /<project_instructions path=\\"hello\/AGENTS\.md\\">\\nUse spaces\./);
  assert.doesNotMatch(first, /Use tabs|Not decided/);
});

test('a call that waits gets the commits with the report', async () => {
  await using rig = await onRepository();
  const task = { title: 'Fix it', task: 'Fix it', isolation: 'sandbox', wait: true };
  const made = rig.server.agent(rig.id, 'delegate_task', task);
  // The parent's agent is in its call, so the subagent's is the next to be asked.
  rig.calls.push([call('bash', { command: `cd hello && ${commit('fix', 'Fix it')}` })]);
  const { isError, output } = (await made) ?? {};
  assert.equal(isError, false, output);
  const branch = /on the branch `(\S+)`/.exec(output ?? '')?.[1];
  assert.ok(branch, output);
  assert.equal(await rig.shell(`git log -1 --format=%s ${branch}`), 'Fix it');
  assert.deepEqual(rig.bodies.map(newReport).filter(Boolean), [], 'it came only there');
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
  assert.match(other.said, new RegExp(`${unpushed}, isn't at GitHub, so this begins at its default branch`));
});

test("a subagent's commits come back also when its parent lost the one it began at", async () => {
  await using rig = await onRepository();
  await rig.shell(commit('local'));
  const { child, shell: inChild } = await rig.delegate('Look');
  await inChild(commit('fix'));

  assert.equal((await sandboxFetch(rig.sandbox, '', { method: 'DELETE' })).status, 200);
  const failed = await rig.report(child);
  assert.match(failed, /Its commits did not come to your clone\. [^]*hello/);
  assert.match(failed, /They are still in its sandbox[^]*`tool_call` with \{"tool":"thread_send"/);
  const cloned = await rig.server.agent(rig.id, 'git_clone', { url: REPO });
  assert.equal(cloned?.isError, false, cloned?.output);
  assert.match(await rig.report(child), / fix\n[0-9a-f]+ local$/m);
});

test('a report comes also when its commits are too large, and the next one brings what is left of them', async () => {
  await using rig = await onRepository();
  const { child, shell: inChild } = await rig.delegate('Look');
  await inChild(LARGE);
  assert.match(await rig.report(child), /did not come to your clone\. [^]*more than 64 MiB, or too long/);
  await inChild(`git reset -q --hard HEAD~1 && ${commit('small')}`);
  assert.match(await rig.report(child), /^[0-9a-f]+ small$/m);
});

test("a subagent's commits come back alone when its parent's own are too large to go along", async () => {
  await using rig = await onRepository();
  await rig.shell(LARGE);
  const { child, shell: inChild } = await rig.delegate('Look');
  await inChild(commit('fix'));
  assert.match(await rig.report(child), /\n[0-9a-f]+ fix\n 1 file changed/);
});

test("commits come with new access to GitHub when the parent's has ended while its sandbox slept", async () => {
  // Each token is due for a new one from the start, as after an hour, and works until the test ends it.
  await using rig = await onRepository({}, GITHUB_TOKEN_MARGIN_MS);
  const { github } = rig;
  const { child, shell: inChild } = await rig.delegate('Look');
  // The subagent builds on a commit that its parent has to get from GitHub.
  await github.advance('octo', 'hello', 'main', 'newer', 'newer\n');
  await inChild(`git pull -q --no-rebase --no-edit origin main 2>/dev/null && ${commit('fix')}`);

  for (const { token, readOnly } of github.minted) if (!readOnly) github.expired.add(token);
  await sandboxFetch(rig.sandbox, '/stop', { method: 'POST', body: '{}' });
  assert.match(await rig.report(child), / fix$/m);
});

test('a stop while the commits are on their way takes the report back, and the next one brings them', async () => {
  await using rig = await onRepository();
  const { server, id, bodies } = rig;
  const { child, sandbox, shell: inChild } = await rig.delegate('Look');
  await inChild(commit('fix'));
  // To say what changed, Git puts a file whose time is new through this filter, which goes on once it is let go.
  await inChild(
    "echo '* filter=slow' > .git/info/attributes && git config filter.slow.clean 'touch ../packing; until [ -e ../let-go ]; do sleep 0.05; done; cat' && touch README",
  );
  const { length } = bodies;
  const sent = server.agent(id, 'thread_send', { session: child, message: 'Report again' });
  await waitFor(() => sandboxFile(sandbox, 'packing'));

  const { run, activeConversationId } = await getSession(server.api, id);
  assert.ok(run.kind === 'waiting');
  await server.api(`/v1/sessions/${id}/conversations/${activeConversationId}/cancel`, 'POST', {
    operationId: crypto.randomUUID(),
    runId: run.runId,
  });
  await sent;
  await inChild('rm .git/info/attributes && touch ../let-go');
  assert.match(await rig.report(child), / fix$/m);
  const reports = bodies.slice(length).map(newReport).filter(Boolean);
  assert.equal(reports.length, 1, 'the one that was stopped never came');
  assert.ok(bodies.some((body) => body.includes('committed stays in its own sandbox')));
});
