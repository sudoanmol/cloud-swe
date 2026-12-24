import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { OperationReceipt, Session, Snapshot } from '@cloud-swe/protocol';
import { BackgroundCommand, BackgroundOutput } from '@cloud-swe/protocol/background';
import { Changes, GitRefs } from '@cloud-swe/protocol/changes';
import { DirectoryListing, FileContent, FileSearchResult } from '@cloud-swe/protocol/files';

import { registerRepo } from '../../src/git/repos.ts';
import { deleteWorkspace, openSandbox, renewWorkspace } from '../../src/sandboxes/index.ts';
import { allowSecret, createSession, getSession, gitServer, settled } from '../support/git-env.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, runEnded, waitFor } from '../support/rig.ts';
import { run } from '../support/sandbox-live.ts';
import { env, live, pause, stateOf, takeTurns } from '../support/vm-live.ts';

await takeTurns();

// The app's server over real VMs, with GitHub answering that the App is installed nowhere.
const noGitHub = { appSettings: {}, handle: async () => Response.json([]) };

async function chat(calls: Call[][], bodies: string[], settings: Record<string, string> = {}, environment?: string) {
  const server = await gitServer(noGitHub, calls, bodies, { ...env, ...settings });
  const { api } = server;

  if (environment) await api(`/v1/environments/${environment}`, 'PUT', {});
  const session = await createSession(api, undefined, undefined, environment);
  const { id: sandboxId } = session.workspace;
  const path = `/v1/sessions/${session.id}`;

  /** Sends a message, and returns its run once that has ended. */
  async function say(text: string, mode = 'reject') {
    const sent = await api(`${path}/conversations/1/messages`, 'POST', {
      operationId: crypto.randomUUID(),
      text,
      mode,
    });

    assert.equal(sent.status, 202, await sent.clone().text());
    const { runId } = OperationReceipt.parse(await sent.json());

    return async () => {
      const ended = await waitFor(
        () => getSession(api, session.id),
        (s) => runEnded(s) && 'runId' in s.run && s.run.runId === runId,
        150_000,
      );

      assert.equal(ended.run.kind, 'completed', JSON.stringify(ended.run));

      return ended;
    };
  }

  return {
    server,
    session,
    sandboxId,
    sandbox: openSandbox(env, { id: sandboxId, provider: 'vm', sandboxId }),
    say,
    read: async (route: string) => {
      const response = await api(`${path}/${route}`);
      assert.equal(response.status, 200, await response.clone().text());

      return response.json();
    },
    result: (callId: string) => bodies.flatMap((body) => toolResults(body)).find((tool) => tool.callId === callId),
    async [Symbol.asyncDispose]() {
      await run(deleteWorkspace(env, { provider: 'vm', sandboxId }));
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
    const first = await it.say('Run the long command');

    // The long command runs, and has started its background process.
    await waitFor(
      async () => Snapshot.parse(await it.read('conversations/1/snapshot')),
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
    await first().catch(() => undefined);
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
    const calls = [[tool('start', 'bash_background', { command: ticker })]];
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

    calls.push([tool('read', 'bash_output', { id: started.id })]);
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

    await using it = await chat(calls, []);
    await (
      await it.say('Turn it off')
    )();
    const died = it.result('dies');
    assert.ok(died?.isError);
    assert.match(died.output, /stopped reporting.*not retried/);
    assert.equal(it.result('look')?.output.trim(), 'ran');
  },
);
