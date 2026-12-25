import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { Snapshot } from '@cloud-swe/protocol';
import { Sandbox } from 'e2b';
import { z } from 'zod';

import { appInstallations, mintInstallationToken } from '../../src/account/github.ts';
import { branchSuffix } from '../../src/git/repos.ts';
import { createSession, getSession, gitServer, send } from '../support/git-env.ts';
import type { Answer } from '../support/lifecycle-rig.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, runEnded, storedText, waitFor } from '../support/rig.ts';
import { realFetch } from '../support/server.ts';
import { host, live as vm, env as vmEnv } from '../support/vm-live.ts';

// Public, owned by the project's owner and set aside for this; the App is installed with contents and pull requests write.
const OWNER = 'sudoanmol';
const REPO = 'cloud-swe-e2e';
const SLUG = `${OWNER}/${REPO}`;
const live = process.env.GITHUB_BACKEND === 'github';

// With --e2b the sandbox is a real E2B one, billed.
const cloud = process.env.WORKSPACE_BACKEND === 'e2b';
const e2bKey = process.env.E2B_API_KEY;

// With --anthropic too, the agent is the real model, billed.
const thinking = Boolean(process.env.ANTHROPIC_API_KEY);

// What one run of the real model may cost: about a dollar's worth of requests, far more than it needs.
const MODEL_REQUESTS = 60;
const Person = z.object({ name: z.string(), email: z.string() });

const Commit = z.object({
  author: z.object({ login: z.string() }).nullable(),
  commit: z.object({ author: Person, committer: Person, message: z.string() }),
});

const github = (token: string, path: string, method = 'GET') =>
  realFetch(`https://api.github.com/repos/${SLUG}${path}`, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'cloud-swe' },
  });

const githubJson = async <S extends z.ZodType>(schema: S, token: string, path: string): Promise<z.output<S>> =>
  schema.parse(await (await github(token, path)).json());

const branches = async (token: string) =>
  (await githubJson(z.array(z.object({ name: z.string() })), token, '/branches?per_page=100')).map(({ name }) => name);

const Ref = z.object({ object: z.object({ sha: z.string() }) });

const Pull = z.object({
  number: z.number(),
  user: z.object({ login: z.string() }),
  base: z.object({ ref: z.string() }),
  merged_at: z.string().nullable(),
});

const Comment = z.object({ body: z.string(), user: z.object({ login: z.string() }) });

/** The commit a branch points at, or null when it does not exist. */
async function readBranch(token: string, name: string) {
  const response = await github(token, `/git/ref/heads/${name}`);

  return response.status === 404 ? null : Ref.parse(await response.json()).object.sha;
}

/** Kills the E2B sandboxes of an app workspace, found by the metadata the server gives them. */
async function killSandboxes(workspaceId: string) {
  const found = await Sandbox.list({
    apiKey: e2bKey,
    query: { metadata: { cloudSweWorkspace: workspaceId } },
  }).nextItems();

  for (const sandbox of found) await Sandbox.kill(sandbox.sandboxId, { apiKey: e2bKey });
}

/** Deletes this run's branches, which also closes a pull request still open from one. */
async function cleanUp(token: string, suffix: string) {
  for (const name of await branches(token)) {
    if (name.endsWith(`-${suffix}`)) await github(token, `/git/refs/heads/${name}`, 'DELETE');
  }
}

/** The App's settings, and an installation token for the test's own reads, minted the way the server mints one. */
async function connect() {
  const key = process.env.GITHUB_APP_PRIVATE_KEY ?? '';
  // The key spans many lines; parsing it proves it reached the container whole.
  assert.equal(createPrivateKey(key).asymmetricKeyType, 'rsa');
  const app = { GITHUB_APP_CLIENT_ID: process.env.GITHUB_APP_CLIENT_ID ?? '', GITHUB_APP_PRIVATE_KEY: key };
  const tokens = (await appInstallations(app)).get(OWNER);
  assert.ok(tokens, "the GitHub App is installed on the scratch repository's account");
  const { token } = await mintInstallationToken(app, tokens.full);
  const { token: readOnly } = await mintInstallationToken(app, tokens.readOnly);

  return { app, token, readOnly };
}

test('the agent clones, pushes and uses gh on real GitHub', { skip: !live, timeout: 600_000 }, async (t) => {
  const template = cloud ? process.env.E2B_TEMPLATE || 'cloud-swe' : 'base';
  const { app, token, readOnly } = await connect();
  const startBranches = await branches(token);
  const main = await readBranch(token, 'main');
  const calls: Call[][] = [];
  const bodies: string[] = [];
  let server: Awaited<ReturnType<typeof gitServer>> | undefined;
  let workspace: string | undefined;
  let suffix: string | undefined;

  try {
    const settings: Record<string, string> = {
      ...(cloud && { WORKSPACE_BACKEND: 'e2b', WORKSPACE_TEMPLATES: template, E2B_API_KEY: e2bKey ?? '' }),
      ...(vm && vmEnv),
    };

    server = await gitServer({ appSettings: app, handle: realFetch }, calls, bodies, settings);
    const { api } = server;
    const session = await createSession(api, `https://github.com/${SLUG}`, template);
    workspace = session.workspace.id;
    suffix = branchSuffix(session.id);
    const branch = `cloud-swe/live-test-${suffix}`;

    /** Runs one tool call as the scripted agent and returns its result. */
    const agent = async (name: string, args: Call['arguments']) => {
      const call = { id: crypto.randomUUID(), name, arguments: args };
      calls.push([call]);
      await send(api, session.id, 'Run ' + name);
      const done = await waitFor(() => getSession(api, session.id), runEnded, 180_000);
      assert.equal(done.run.kind, 'completed');
      const result = toolResults(bodies.at(-1) ?? '').find((entry) => entry.callId === call.id);
      assert.ok(result, 'the tool answered');

      return result;
    };

    const bash = (command: string) => agent('bash', { command });
    const branchTip = () => readBranch(token, branch);

    await t.test('a session created with the repository clones it', async () => {
      const head = await bash(
        // On a timeout, ls-remote shows how GitHub answers.
        `(timeout 90 sh -c 'until [ -f ${REPO}/README.md ]; do sleep 1; done' || { git ls-remote https://github.com/${SLUG} HEAD; exit 1; }) && git -C ${REPO} rev-parse HEAD`,
      );

      assert.equal(head.isError, false, head.output);
      assert.equal(/[0-9a-f]{40}/.exec(head.output)?.[0], main);
    });

    await t.test("a subagent's token reads the repository and can't write to it", async () => {
      assert.equal(await readBranch(readOnly, 'main'), main);

      const { status } = await realFetch(`https://api.github.com/repos/${SLUG}/git/refs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readOnly}`, 'User-Agent': 'cloud-swe' },
        body: JSON.stringify({ ref: `refs/heads/cloud-swe/live-read-only-${suffix}`, sha: main }),
      });

      assert.equal(status, 403);
    });

    await t.test('the agent commits and pushes its session branch, authored by the bot', async () => {
      const pushed = await bash(
        `cd ${REPO} && git checkout -q -b work && echo ${suffix} > live-${suffix}.txt && git add . && git commit -qm "Live test ${suffix}" && git push -q origin HEAD:${branch} && git rev-parse HEAD`,
      );

      assert.equal(pushed.isError, false, pushed.output);
      const tip = /[0-9a-f]{40}/.exec(pushed.output)?.[0] ?? '';
      assert.equal(await branchTip(), tip);

      const { author, commit } = await githubJson(Commit, token, `/commits/${tip}`);
      const bot = { name: 'cloud-swe[bot]', email: '332717987+cloud-swe[bot]@users.noreply.github.com' };
      assert.deepEqual(commit.author, bot);
      assert.deepEqual(commit.committer, bot);
      assert.equal(author?.login, 'cloud-swe[bot]', 'GitHub links the commit to the bot account');

      // The Docker double mounts the workspace noexec, so Git skips the hook there; a real sandbox runs it.
      if (cloud || vm)
        assert.match(commit.message, /\n\nCo-authored-by: Octo Cat <42\+octo@users\.noreply\.github\.com>$/);
    });

    await t.test(
      'gh opens a pull request as the bot, comments on it and merges it, with nobody approving',
      async () => {
        // Merged into a branch of this run's own, so the scratch repository's main never moves.
        const base = `cloud-swe/live-base-${suffix}`;

        const merged = await bash(
          [
            `cd ${REPO} && git push -q origin origin/main:refs/heads/${base}`,
            `gh pr create --head ${branch} --base ${base} --title "Live test ${suffix}" --body "Opened by the live test."`,
            `gh pr comment ${branch} --body "Comment ${suffix}"`,
            // GitHub works out whether a new pull request can merge a moment after it opens.
            `for attempt in 1 2 3 4 5 6; do gh pr merge ${branch} --merge && break; sleep 5; done`,
            `gh pr view ${branch} --json state --jq .state`,
          ].join(' && '),
        );

        assert.equal(merged.isError, false, merged.output);
        assert.match(merged.output, /MERGED\s*$/);

        const [pull] = await githubJson(z.array(Pull), token, `/pulls?state=all&head=${OWNER}:${branch}`);

        assert.ok(pull, 'the pull request exists');
        assert.equal(pull.user.login, 'cloud-swe[bot]');
        assert.equal(pull.base.ref, base);
        assert.ok(pull.merged_at, 'GitHub merged it');
        assert.notEqual(await readBranch(token, base), main, 'the merge moved the base branch');

        const comments = await githubJson(z.array(Comment), token, `/issues/${pull.number}/comments`);

        assert.deepEqual(comments, [{ body: `Comment ${suffix}`, user: { login: 'cloud-swe[bot]' } }]);
      },
    );

    await t.test('the agent deletes a branch with a plain git push', async () => {
      const base = `cloud-swe/live-base-${suffix}`;
      const deleted = await bash(`cd ${REPO} && git push -q origin --delete ${base}`);

      assert.equal(deleted.isError, false, deleted.output);
      assert.equal(await readBranch(token, base), null);
    });
  } finally {
    await server?.[Symbol.asyncDispose]();

    if (cloud && workspace) await killSandboxes(workspace);
    if (vm && workspace) await host('DELETE', `/sandboxes/${workspace}`);
    if (suffix) await cleanUp(token, suffix);
  }

  assert.deepEqual(await branches(token), startBranches, 'every branch this run created is gone');
  assert.equal(await readBranch(token, 'main'), main);
});

test(
  "the real model pushes, asks for a key's site, uses the key and loses it once it's deleted",
  { skip: !live || !cloud || !thinking, timeout: 900_000 },
  async (t) => {
    const template = process.env.E2B_TEMPLATE || 'cloud-swe';
    const { app, token } = await connect();
    const startBranches = await branches(token);
    // Made up. The echo service answers with the headers it received.
    const value = `made-up-${crypto.randomUUID()}`;
    const modelKey = process.env.ANTHROPIC_API_KEY ?? '';
    let requests = 0;

    const answer: Answer = (body, request) =>
      ++requests > MODEL_REQUESTS
        ? new Response('The test has spent what it may', { status: 400 })
        : realFetch(request.url, { method: 'POST', headers: request.headers, body });

    const server = await gitServer({ appSettings: app, handle: realFetch, answer }, [], [], {
      WORKSPACE_BACKEND: 'e2b',
      WORKSPACE_TEMPLATES: template,
      E2B_API_KEY: e2bKey ?? '',
      ANTHROPIC_API_KEY: modelKey,
      // A deleted secret stops with the next tick, which is 2 minutes away by default.
      KEEPALIVE_INTERVAL_SECONDS: '20',
    });

    const { api } = server;
    let workspace: string | undefined;
    let suffix: string | undefined;

    try {
      await api('/v1/environments/dev', 'PUT', {});
      // As a person adds one in Settings: a name and a key, and nothing about where it goes.
      const saved = await api('/v1/environments/dev/network-secrets/ECHO_API_KEY', 'PUT', { value });
      assert.equal(saved.status, 200, await saved.text());

      const session = await createSession(api, `https://github.com/${SLUG}`, template, 'dev');
      workspace = session.workspace.id;
      suffix = branchSuffix(session.id);
      const branch = `cloud-swe/live-model-${suffix}`;
      let seen = 0;

      const entries = async () =>
        Snapshot.parse(await (await api(`/v1/sessions/${session.id}/conversations/1/snapshot`)).json()).history.entries;

      /** Waits for a run other than `before` to end, and returns the session and the tool calls that run made. */
      const outcome = async (before: string) => {
        const done = await waitFor(
          () => getSession(api, session.id),
          (now) => runEnded(now) && JSON.stringify(now.run) !== before,
          300_000,
        );

        const all = await entries();
        const added = all.slice(seen);
        seen = all.length;
        const tools = added.flatMap((entry) => (entry.kind === 'tool' ? [entry] : []));

        // The run's own record of what the model did, for a person to judge.
        for (const tool of tools) t.diagnostic(`${tool.name} ${JSON.stringify(tool.arguments).slice(0, 600)}`);
        t.diagnostic(`${requests} model requests, $${done.usage.cost.total.toFixed(3)} so far`);
        assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));

        return { session: done, tools };
      };

      const run = async () => JSON.stringify((await getSession(api, session.id)).run);

      const ask = async (text: string) => {
        const before = await run();
        await send(api, session.id, text);

        return outcome(before);
      };

      await t.test('it commits and pushes with plain git', async () => {
        await ask(
          `The repository ${REPO} is cloned in your working directory. On a new branch named exactly ${branch}, add a file live-${suffix}.txt that says hello, commit it and push the branch. Don't open a pull request.`,
        );

        assert.ok(await readBranch(token, branch), 'the branch is on GitHub');
      });

      await t.test(
        "it asks for the site and header of a key that goes nowhere yet, from the service's docs",
        async () => {
          const { session: asked } = await ask(
            'I added my key for the Echo API to the environment as ECHO_API_KEY. Its docs say: "GET https://postman-echo.com/get returns what you sent. Put your key in the X-Api-Key header." Call it with my key and tell me the HTTP status and which headers it saw.',
          );

          const [request] = asked.secretRequests;
          assert.ok(request, 'the agent asked');

          assert.deepEqual(
            [request.name, request.hosts, request.header.toLowerCase(), request.format, request.saved],
            ['ECHO_API_KEY', ['postman-echo.com'], 'x-api-key', '{key}', true],
          );

          t.diagnostic(`reason: ${request.reason}`);

          const before = await run();

          const allowed = await api(`/v1/sessions/${session.id}/secret-requests/${request.id}`, 'POST', {
            allow: true,
          });

          assert.equal(allowed.status, 200, await allowed.text());
          // The agent may hide the key it prints, so the deleted-key step below is what proves the key reached the service.
          await outcome(before);
        },
      );

      await t.test(
        'it works out the site and an unusual header alone, for a service it is only told the name of',
        async () => {
          const second = await api('/v1/environments/dev/network-secrets/ELEVENLABS_API_KEY', 'PUT', { value });
          assert.equal(second.status, 200, await second.text());

          const { session: asked } = await ask(
            'I also added my ElevenLabs key as ELEVENLABS_API_KEY. Tell me how many voices my account has.',
          );

          const request = asked.secretRequests.find(({ name }) => name === 'ELEVENLABS_API_KEY');
          assert.ok(request, 'the agent asked');

          assert.deepEqual(
            [request.hosts, request.header.toLowerCase(), request.format, request.saved],
            [['api.elevenlabs.io'], 'xi-api-key', '{key}', true],
          );

          // Declined, so the made-up key never goes there.
          const before = await run();

          const declined = await api(`/v1/sessions/${session.id}/secret-requests/${request.id}`, 'POST', {
            decline: true,
          });

          assert.equal(declined.status, 200, await declined.text());
          await outcome(before);
        },
      );

      await t.test('a key deleted during one long command stops being sent before it ends', async () => {
        const before = await run();
        await send(
          api,
          session.id,
          "Run exactly this with your bash tool, in the foreground, once, with a timeout of 200 seconds: for i in $(seq 1 24); do curl -s https://postman-echo.com/get | grep -q 'made-up-' && echo sent || echo gone; sleep 4; done",
        );

        await waitFor(
          async () =>
            Snapshot.parse(await (await api(`/v1/sessions/${session.id}/conversations/1/snapshot`)).json()).live.tools,
          (tools) => tools.some((tool) => tool.name === 'bash' && tool.outcome.kind === 'running'),
          60_000,
        );

        // Long enough for the first requests to go out with the key.
        await setTimeout(12_000);
        const deleted = await api('/v1/environments/dev/network-secrets/ECHO_API_KEY', 'DELETE');
        assert.equal(deleted.status, 200, await deleted.text());

        const { tools } = await outcome(before);
        const output = tools.map((tool) => (tool.outcome.kind === 'succeeded' ? tool.outcome.output : '')).join('\n');
        const said = output.match(/^(sent|gone)$/gm) ?? [];
        t.diagnostic(said.join(' '));
        assert.equal(said.length, 24, output);
        assert.equal(said[0], 'sent');
        assert.equal(said.at(-1), 'gone');
        assert.equal(said.lastIndexOf('sent') < said.indexOf('gone'), true, 'gone for good');
      });

      await t.test("it can still push after the key's rules went, and nothing stored holds a token", async () => {
        const tip = await readBranch(token, branch);
        await ask(`Add a second line to live-${suffix}.txt, commit it and push to the same branch.`);
        const next = await readBranch(token, branch);
        assert.ok(next && next !== tip, 'the branch moved');

        const stored = await storedText(server.dataDir);
        assert.ok(stored.includes(`live-${suffix}.txt`), 'the scan finds the stored messages');
        assert.doesNotMatch(stored, /ghs_[A-Za-z0-9]{20}/);
        assert.equal(stored.includes(modelKey), false, 'nothing stores the model key in the clear');
      });
    } finally {
      await server[Symbol.asyncDispose]();

      if (workspace) await killSandboxes(workspace);

      if (suffix) await cleanUp(token, suffix);
    }

    assert.deepEqual(await branches(token), startBranches, 'every branch this run created is gone');
  },
);
