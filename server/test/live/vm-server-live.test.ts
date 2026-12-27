import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ListSessionsResponse, OperationReceipt, Session } from '@cloud-swe/protocol';
import { BackgroundCommand, BackgroundOutput } from '@cloud-swe/protocol/background';
import { Changes, GitRefs } from '@cloud-swe/protocol/changes';
import { DirectoryListing, FileContent, FileSearchResult } from '@cloud-swe/protocol/files';

import { registerRepo } from '../../src/git/repos.ts';
import { deleteWorkspace, openSandbox, renewWorkspace } from '../../src/sandboxes/index.ts';
import { installationId } from '../../src/sandboxes/store.ts';
import { readSnapshot } from '../support/event-stream.ts';
import { allowSecret, createSession, getSession, gitServer, settled } from '../support/git-env.ts';
import type { Answer } from '../support/lifecycle-rig.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, runEnded, sandboxSettled, waitFor } from '../support/rig.ts';
import { run } from '../support/sandbox-live.ts';
import { realFetch } from '../support/server.ts';
import { env, host, live, pause, stateOf, takeTurns } from '../support/vm-live.ts';

await takeTurns();

// The app's server over real VMs, with GitHub answering that the App is installed nowhere.
const noGitHub = { appSettings: {}, handle: async () => Response.json([]) };

async function chat(
  calls: Call[][],
  bodies: string[],
  settings: Record<string, string> = {},
  environment?: string,
  answer?: Answer,
) {
  const server = await gitServer({ ...noGitHub, answer }, calls, bodies, { ...env, ...settings });
  const { api } = server;

  if (environment) await api(`/v1/environments/${environment}`, 'PUT', {});
  const session = await createSession(api, undefined, environment);
  const { id: sandboxId } = session.workspace;
  const path = `/v1/sessions/${session.id}`;

  /** Sends a message, here or to a subagent, and returns its run once that has ended. */
  async function say(text: string, mode = 'reject', to = session.id) {
    const { activeConversationId } = await getSession(api, to);
    const sent = await api(`/v1/sessions/${to}/conversations/${activeConversationId}/messages`, 'POST', {
      operationId: crypto.randomUUID(),
      text,
      mode,
    });

    assert.equal(sent.status, 202, await sent.clone().text());
    const { runId } = OperationReceipt.parse(await sent.json());

    return async () => {
      const ended = await waitFor(
        () => getSession(api, to),
        (s) => runEnded(s) && 'runId' in s.run && s.run.runId === runId,
        150_000,
      );

      assert.equal(ended.run.kind, 'completed', JSON.stringify(ended.run));

      return ended;
    };
  }

  /** Runs one call, here or in a subagent, and returns what the agent got back. */
  async function use(name: string, args: Call['arguments'], to = session.id) {
    const id = crypto.randomUUID();
    calls.push([tool(id, name, args)]);
    await (
      await say('Go', 'reject', to)
    )();
    const result = bodies.flatMap((body) => toolResults(body)).find((one) => one.callId === id);
    assert.ok(result);

    return result;
  }

  return {
    server,
    session,
    sandboxId,
    use,
    calls,
    sandbox: openSandbox(env, { id: sandboxId, provider: 'vm', sandboxId }),
    say,
    /** The IDs of every sandbox this server has. */
    sandboxes: async () => {
      const mine = installationId(server.store(session.id).db);
      const listed = await host<{ sandboxId: string }[]>('GET', `/sandboxes?installationId=${mine}`);

      return listed.map((one) => one.sandboxId).sort();
    },
    read: async (route: string) => {
      const response = await api(`${path}/${route}`);
      assert.equal(response.status, 200, await response.clone().text());

      return response.json();
    },
    result: (callId: string) => bodies.flatMap((body) => toolResults(body)).find((tool) => tool.callId === callId),
    async [Symbol.asyncDispose]() {
      const { sessions } = ListSessionsResponse.parse(await (await api('/v1/sessions')).json());
      const all = await Promise.all(sessions.map(({ id }) => getSession(api, id)));
      const made = new Set([sandboxId, ...all.map(({ workspace }) => workspace.id)]);
      for (const one of made) await run(deleteWorkspace(env, { provider: 'vm', sandboxId: one }));
      await server[Symbol.asyncDispose]();
    },
  };
}

const tool = (id: string, name: string, args: Call['arguments']): Call => ({ ...call(name, args), id });

/** Cuts its idle hour short, and waits until it falls asleep by itself. The end of a run sets the hour, so it asks again. */
const asleep = (sandboxId: string) =>
  waitFor(
    async () => {
      if ((await stateOf(sandboxId)) === 'stopped') return true;
      // Refused when it has just fallen asleep.
      await run(renewWorkspace(env, { provider: 'vm', sandboxId }, 1)).catch(() => undefined);
      await delay(4000);

      return false;
    },
    Boolean,
    90_000,
  );

test(
  'a command survives a sleep, and a message or a read wakes the sandbox with its programs',
  { skip: !live, timeout: 300_000 },
  async () => {
    const calls = [
      [tool('write1', 'write', { path: 'repo/note.txt', content: 'kept\n' })],
      [
        tool('git1', 'bash', {
          command:
            'cd repo && git init -q && git add note.txt && git -c user.email=test@example.com -c user.name=Test commit -qm kept',
        }),
      ],
      [tool('edit1', 'edit', { path: 'repo/note.txt', edits: [{ oldText: 'kept', newText: 'edited' }] })],
      [
        tool('long', 'bash', {
          // The background process proves that memory came back, not just the disk.
          command: 'nohup sleep 900 >/dev/null 2>&1 & echo $! > sleeper.pid; sleep 15; printf finished',
        }),
      ],
    ];

    // Three intervals are the deadline of an active run.
    await using it = await chat(calls, [], { KEEPALIVE_INTERVAL_SECONDS: '2' });
    const { api } = it.server;
    registerRepo(it.server.store(it.session.id), 'https://github.com/octo/live', 'repo', '0');
    await it.say('Run the long command');

    // The long command runs, and has started its background process.
    await waitFor(
      async () => readSnapshot(await api(`/v1/sessions/${it.session.id}/conversations/1/events`)),
      ({ live: state }) =>
        state.tools.some(({ toolCallId, outcome }) => toolCallId === 'long' && outcome.kind === 'running'),
      60_000,
    );
    await waitFor(
      async () => (await api(`/v1/sessions/${it.session.id}/files/content?path=sleeper.pid`)).status,
      (status) => status === 200,
      30_000,
    );

    const listed = DirectoryListing.parse(await it.read('files'));
    assert.ok(listed.entries.some((entry) => entry.path === 'repo' && entry.kind === 'directory'));
    const note = { kind: 'text', path: 'repo/note.txt', size: 7, text: 'edited\n' };
    assert.deepEqual(FileContent.parse(await it.read('files/content?path=repo/note.txt')), note);
    assert.deepEqual(
      FileSearchResult.parse(await it.read('files/search?query=NOTE')).matches.map((match) => match.path),
      ['repo/note.txt'],
    );
    const changes = Changes.parse(await it.read('changes?scope=uncommitted'));
    assert.deepEqual(changes.totals, { files: 1, added: 1, removed: 1 });
    assert.equal(GitRefs.parse(await it.read('changes/refs')).commits[0]?.subject, 'kept');

    await pause(it.sandboxId);
    const followUp = await it.say('A follow-up while asleep', 'followUp');
    await followUp();
    const long = it.result('long');
    assert.ok(long && !long.isError, long?.output);
    assert.match(long.output, /finished/);

    // A read wakes it, starts no run, and it falls asleep again.
    await asleep(it.sandboxId);
    assert.deepEqual(FileContent.parse(await it.read('files/content?path=repo/note.txt')), note);
    assert.equal(await stateOf(it.sandboxId), 'running');
    assert.equal(Session.parse(await (await api(`/v1/sessions/${it.session.id}`)).json()).run.kind, 'completed');
    await asleep(it.sandboxId);

    calls.push([tool('check', 'bash', { command: 'cat repo/note.txt; kill -0 "$(cat sleeper.pid)" && echo alive' })]);
    await (
      await it.say('Check what survived')
    )();
    assert.match(it.result('check')?.output ?? '', /edited\nalive/);
  },
);

test('a command during which memory ran out says so', { skip: !live, timeout: 120_000 }, async () => {
  await using it = await chat([], []);
  const bash = async (command: string) => (await it.use('bash', { command })).output;
  // Asked of the kernel, because systemd doesn't answer yet this soon after the boot.
  const small = [
    'cd /sys/fs/cgroup',
    'echo +memory >cgroup.subtree_control',
    'mkdir small',
    'echo 50M >small/memory.max',
    'echo 0 >small/memory.swap.max',
    'echo $$ >small/cgroup.procs',
  ].join(' && ');
  // The command itself ends well: only the kernel knows that its child was killed.
  const eats = `sudo sh -c '${small} && exec tail /dev/zero'; echo went on`;
  assert.match(await bash(eats), /went on\n[^]*ran out of memory/);
  assert.doesNotMatch(await bash('echo fine'), /ran out of memory/);
});

test(
  'programs get a network secret, and no value is in the sandbox, before and after a sleep',
  { skip: !live, timeout: 300_000 },
  async () => {
    const calls: Call[][] = [];
    const bodies: string[] = [];
    await using it = await chat(calls, bodies, {}, 'dev');
    const { api } = it.server;
    // An echo service answers with the headers it received, so only a checksum of its answer may reach the command's log.
    // The value is made up.
    const value = 'sk-made-up-value';
    await allowSecret(api, calls, it.session.id, { name: 'KEY', value, hosts: ['postman-echo.com'] });

    const bash = async (command: string) => {
      const id = crypto.randomUUID();
      calls.push([tool(id, 'bash', { command })]);
      await (
        await it.say('Run it')
      )();

      return it.result(id)?.output ?? '';
    };

    const url = 'https://postman-echo.com/get';
    const expected = createHash('sha256').update(`Bearer ${value}\n`).digest('hex');

    const requests = [
      `curl -sS ${url} -H "Authorization: Bearer $KEY"`,
      `node -e "fetch('${url}').then((r) => r.text()).then(console.log)"`,
      `python3 -c "import urllib.request as u; print(u.urlopen(u.Request('${url}', headers={'User-Agent': 'curl'})).read())"`,
      `chromium --headless --no-sandbox --disable-gpu --dump-dom ${url} 2>/dev/null`,
      `docker run --rm curlimages/curl -sS ${url}`,
      `docker run --rm node:24-alpine node -e "fetch('${url}').then((r) => r.text()).then(console.log)"`,
    ];

    for (const round of ['before', 'after']) {
      for (const request of requests)
        assert.ok(
          (await bash(`${request} | grep -oE 'Bearer sk-[a-z-]+' | sha256sum`)).includes(expected),
          `${request}, ${round} the sleep`,
        );
      assert.match(await bash('sudo grep -rlsI sk-made-u[p] /home /tmp /etc /var/log /run || echo clean'), /clean/);

      if (round === 'before') await pause(it.sandboxId);
    }

    await settled(api, it.session.id);
  },
);

test(
  'a background command never keeps a sandbox awake, survives its sleeps, and a stop meanwhile happens at the next wake',
  { skip: !live, timeout: 300_000 },
  async () => {
    const ticker = 'echo $$ > /tmp/ticker.pid; i=0; while true; do echo tick-$i; i=$((i+1)); sleep 1; done';
    const calls = [[tool('start', 'bash', { command: ticker, background: true })]];
    await using it = await chat(calls, [], { KEEPALIVE_INTERVAL_SECONDS: '3' });
    const { api } = it.server;

    const output = async (id: string) => BackgroundOutput.parse(await it.read(`background-commands/${id}/output`));

    const lastTick = (text: string) =>
      Math.max(-1, ...[...text.matchAll(/tick-(\d+)/g)].map((match) => Number(match[1])));

    await (
      await it.say('Start the ticker')
    )();
    const [started] = (await getSession(api, it.session.id)).backgroundCommands;
    assert.ok(started);
    await asleep(it.sandboxId);

    // The output route returns the saved tail and doesn't wake it.
    const saved = await output(started.id);
    assert.equal(saved.live, false);
    assert.equal(await stateOf(it.sandboxId), 'stopped', 'reading never woke it');

    calls.push([tool('read', 'tool_call', { tool: 'bash_output', arguments: { id: started.id } })]);
    await (
      await it.say('Read the ticker')
    )();
    const result = it.result('read');
    assert.ok(result && !result.isError, result?.output);
    assert.match(result.output, /: running\./);
    assert.ok(lastTick(result.output) > lastTick(saved.text), result.output);

    await asleep(it.sandboxId);
    const stopped = await api(`/v1/sessions/${it.session.id}/background-commands/${started.id}/stop`, 'POST', {});
    assert.equal(stopped.status, 200, await stopped.clone().text());
    const marked = BackgroundCommand.parse(await stopped.json());
    assert.equal(marked.state === 'running' && marked.stopping, true);
    assert.equal(await stateOf(it.sandboxId), 'stopped', 'the stop never woke it');

    calls.push([
      tool('look', 'bash', { command: 'sleep 3; kill -0 "$(cat /tmp/ticker.pid)" && echo alive || echo gone' }),
    ]);
    await (
      await it.say('Wake up')
    )();
    assert.match(it.result('look')?.output ?? '', /gone/);

    // The app reads its end once a second at most.
    const ended = await waitFor(
      () => output(started.id),
      ({ command }) => command.state === 'exited',
      30_000,
    );
    assert.deepEqual(ended.command.state === 'exited' && [ended.command.termination, ended.command.stoppedBy], [
      'stopped',
      'user',
    ]);
  },
);

test(
  'a command whose VM dies is lost, never runs again, and its files are there',
  { skip: !live, timeout: 300_000 },
  async () => {
    const calls = [
      [
        tool('dies', 'bash', {
          command: `echo ran >> count; sync; sudo sh -c 'echo o > /proc/sysrq-trigger'; sleep 100`,
        }),
      ],
      [tool('look', 'bash', { command: 'cat count' })],
    ];

    // Each renewal looks at the sandbox, and wakes one that died.
    await using it = await chat(calls, [], { KEEPALIVE_INTERVAL_SECONDS: '3' });
    await (
      await it.say('Turn it off')
    )();
    const died = it.result('dies');
    assert.ok(died?.isError);
    assert.match(died.output, /stopped reporting.*not retried/);
    assert.equal(it.result('look')?.output.trim(), 'ran');
  },
);

const HELLO = 'https://github.com/octo/hello';

/** A chat with a commit, a package that Git ignores, and changes in no commit, and what its subagents need to be found. */
async function withRepo(bodies: string[] = []) {
  const it = await chat([], bodies);
  const { api } = it.server;

  const sh = async (command: string, to = it.session.id) => {
    const result = await it.use('bash', { command: `cd hello && ${command}` }, to);
    assert.equal(result.isError, false, result.output);

    return result.output.trim();
  };

  await it.use('bash', {
    command: `git init -q -b main hello && cd hello && git config user.name A && git config user.email a@example.test
      echo node_modules > .gitignore && git add . && git commit -qm first
      mkdir node_modules && echo installed > node_modules/package && echo draft > untracked`,
  });
  it.server.store(it.session.id).saveRepos({ baseUrl: HELLO, repos: [{ url: HELLO, path: 'hello' }] });

  /** Makes a subagent that reports at once, and returns its session once its sandbox is ready. */
  const delegate = async (title: string, isolation = 'shared') => {
    const made = await it.use('delegate_task', { title, task: 'Work', isolation, wait: true });
    assert.equal(made.isError, false, made.output);
    const { sessions } = ListSessionsResponse.parse(await (await api('/v1/sessions')).json());
    const child = sessions.find((one) => one.title === title);
    assert.ok(child);

    return waitFor(() => getSession(api, child.id), sandboxSettled, 60_000);
  };

  return { ...it, sh, delegate, [Symbol.asyncDispose]: () => it[Symbol.asyncDispose]() };
}

test(
  "a subagent with a sandbox of its own works in a copy of its parent's, and its commits come back",
  { skip: !live, timeout: 300_000 },
  async () => {
    const bodies: string[] = [];
    await using it = await withRepo(bodies);
    const child = await it.delegate('Fix it', 'sandbox');
    assert.notEqual(child.workspace.id, it.sandboxId);
    assert.equal(
      await it.sh('cat node_modules/package; ls; git status --short', child.id),
      'installed\nnode_modules',
      'ignored files came along, and what was not committed did not',
    );
    const branch = await it.sh('git branch --show-current', child.id);
    assert.match(branch, /^subagent\/fix-it-/);
    assert.equal(await it.sh('cat untracked'), 'draft');

    await it.sh('git commit -q --allow-empty -m fixed', child.id);
    // It reports again, and its commits come with that. The report starts a run of its own, maybe before the end of the
    // one that asked is seen, so that end isn't waited for.
    it.calls.push([tool('again', 'thread_send', { session: child.id, message: 'Report again' })]);
    await it.say('Go');
    await waitFor(() => bodies.some((body) => body.includes('What it committed is on the branch')) || undefined);
    await settled(it.server.api, it.session.id);
    assert.equal(await it.sh(`git log -1 --format=%s ${branch}`), 'fixed');

    // A file where Git wants to put the copied branches: this one can't be set up, and gives way to a worktree.
    const before = await it.sandboxes();
    await it.sh('mkdir -p .git/refs/cloud-swe && touch .git/refs/cloud-swe/copied');
    const other = await it.delegate('Another', 'sandbox');
    assert.deepEqual(await it.sandboxes(), before);
    assert.equal(other.workspace.id, it.sandboxId);
    // Its commands start in the worktree.
    const { output } = await it.use('bash', { command: 'cat node_modules/package; ls' }, other.id);
    assert.equal(output, 'installed\nnode_modules\n');
    assert.equal(await it.sh('cat untracked'), 'draft');
  },
);

test('a chat stopped while a copy is made for it leaves no sandbox', { skip: !live, timeout: 300_000 }, async () => {
  await using it = await withRepo();
  const { api } = it.server;
  const before = await it.sandboxes();
  it.calls.push([tool('make', 'delegate_task', { title: 'Stopped', task: 'Work', isolation: 'sandbox', wait: true })]);
  await it.say('Go');
  await waitFor(async () => (await it.sandboxes()).length > before.length, Boolean, 60_000);

  const { run: current } = await getSession(api, it.session.id);
  assert.ok('runId' in current);
  const stopped = await api(`/v1/sessions/${it.session.id}/conversations/1/cancel`, 'POST', {
    operationId: crypto.randomUUID(),
    runId: current.runId,
  });
  assert.equal(stopped.status, 202, await stopped.clone().text());
  assert.equal((await settled(api, it.session.id)).run.kind, 'cancelled');
  await waitFor(async () => (await it.sandboxes()).length === before.length, Boolean, 60_000);
  assert.deepEqual(await it.sandboxes(), before);
});

test(
  'a subagent with a worktree works in a copy of the whole checkout, also after a sleep',
  { skip: !live, timeout: 300_000 },
  async () => {
    await using it = await withRepo();
    const child = await it.delegate('Fix it', 'worktree');
    assert.equal(child.workspace.id, it.sandboxId);
    const use = async (command: string) => (await it.use('bash', { command }, child.id)).output;
    assert.equal(await use('cat node_modules/package; ls; git status --short'), 'installed\nnode_modules\n');
    await pause(it.sandboxId);
    assert.equal(await use('echo changed > untracked; git branch --show-current | cut -d- -f1'), 'subagent/fix\n');
    assert.equal(await it.sh('cat untracked; git status --short'), 'draft\n?? untracked');
  },
);

test(
  "a subagent works in its parent's sandbox, wakes it, and makes none",
  { skip: !live, timeout: 300_000 },
  async () => {
    await using it = await withRepo();
    const before = await it.sandboxes();
    const child = await it.delegate('Look around');
    assert.equal(child.workspace.id, it.sandboxId);
    await pause(it.sandboxId);
    assert.equal(await it.sh('cat untracked && echo changed > untracked', child.id), 'draft');
    assert.equal(await it.sh('cat untracked'), 'changed');
    assert.equal(await stateOf(it.sandboxId), 'running');
    assert.deepEqual(await it.sandboxes(), before);
  },
);

test(
  'a command that goes on after its call keeps the sandbox awake, survives a sleep, and wakes the agent once',
  { skip: !live, timeout: 300_000 },
  async () => {
    const bodies: string[] = [];
    // An active sandbox sleeps after three intervals that nobody renews.
    await using it = await chat([], bodies, { KEEPALIVE_INTERVAL_SECONDS: '3', COMMAND_RECONCILE_MS: '1000' });
    const { api } = it.server;
    it.calls.push([tool('slow', 'bash', { command: 'for i in $(seq 40); do echo tick-$i; sleep 1; done', wait: 1 })]);
    await it.say('Go');
    await waitFor(
      () => getSession(api, it.session.id),
      ({ run: { kind } }) => kind === 'waiting',
      30_000,
    );
    assert.match(it.result('slow')?.output ?? '', /still running/);

    await delay(15_000);
    assert.equal(await stateOf(it.sandboxId), 'running');
    await pause(it.sandboxId);

    const ended = await settled(api, it.session.id, 120_000);
    assert.equal(ended.run.kind, 'completed');
    await delay(5000);
    const woken = bodies.at(-1)?.split(/\[Your background command [0-9a-f-]{36}: exited/) ?? [];
    assert.equal(woken.length, 2, 'told once');
    assert.match(woken[1] ?? '', /tick-40/);
    assert.equal(bodies.length, 3);
  },
);

// Billed at about $0.10, with --anthropic beside --vm.
const key = process.env.ANTHROPIC_API_KEY ?? '';

test(
  'while a real chat waits nine minutes for a command, the provider keeps its cache',
  { skip: !live || !key, timeout: 900_000 },
  async () => {
    await using it = await chat([], [], { ANTHROPIC_API_KEY: key }, undefined, (body, request) =>
      realFetch(request.url, { method: 'POST', headers: request.headers, body, signal: request.signal }),
    );
    const { api } = it.server;
    // Long enough that keeping it in the cache pays.
    const numbers = Array.from({ length: 9000 }, (_, i) => (i * 7919) % 10_007).join(' ');
    await it.say(
      `Run \`sleep 540; echo finished-$((40 + 2))\` with bash, once and as it is, and tell me what it prints. Ignore these numbers: ${numbers}`,
    );

    // The call returns after two minutes, and the cache lasts five.
    const { usage: before } = await waitFor(
      () => getSession(api, it.session.id),
      ({ run: { kind } }) => kind === 'waiting',
      240_000,
    );
    const { run: ended, usage } = await settled(api, it.session.id, 600_000);
    assert.equal(ended.kind, 'completed');
    const [written, read] = [usage.cacheWrite - before.cacheWrite, usage.cacheRead - before.cacheRead];
    assert.ok(read > before.cacheWrite && written < before.cacheWrite / 2, JSON.stringify({ before, usage }));
  },
);
