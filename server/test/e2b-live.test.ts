/**
 * Path: server/test/e2b-live.test.ts
 * Used by: bun run test.
 * Purpose: Exercises the real E2B adapter and its lifecycle, the network token's refusal while a real sandbox is paused, and a background command across pauses and a stop while paused; runs only with bun run test --e2b, and is billed.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse, OperationReceipt, Session, Snapshot } from '@cloud-swe/protocol';
import { BackgroundCommand, BackgroundOutput } from '@cloud-swe/protocol/background';
import { Changes, GitRefs } from '@cloud-swe/protocol/changes';
import { DirectoryListing, FileContent, FileSearchResult } from '@cloud-swe/protocol/files';
import { SessionCreation, WorkspaceRecord } from '@cloud-swe/protocol/storage';
import type { ToolCall } from '@earendil-works/pi-ai';
import { Sandbox } from 'e2b';
import { Effect } from 'effect';
import { Response as WorkerResponse } from 'miniflare';

import { EGRESS_PATHS, NONCE_HEADER, TOKEN_HEADER } from '../src/sandbox/egress-daemon.ts';
import { dispatchRemoteCommand, readRemoteFile, remoteFileInfo } from '../src/sandbox/remote.ts';
import { supervisorCommand } from '../src/sandbox/runner.ts';
import {
  deleteWorkspace,
  inspectWorkspace,
  listSandboxes,
  provisionWorkspace,
  recoverOrProvisionWorkspace,
  renewWorkspace,
  resumeWorkspace,
  waitForWorkspace,
} from '../src/workspaces/index.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { callApi, headers, type Json, model, runEnded, waitFor } from './rig.ts';
import { configuredModel, forwardOutbound, runtime } from './runtime.ts';
import {
  checkDeleteGone,
  checkDeletePaused,
  checkSandboxAdapter,
  checkSandboxListing,
  commandExited,
  newCommand,
} from './sandbox-live.ts';

// Billed: runs only with WORKSPACE_BACKEND=e2b, and every sandbox it creates is deleted.
const live = process.env.WORKSPACE_BACKEND === 'e2b';
const apiKey = process.env.E2B_API_KEY;
const env = { E2B_API_KEY: apiKey, WORKSPACE_BACKEND: 'e2b' } as const;
const run = <Value, Failure>(effect: Effect.Effect<Value, Failure>) => Effect.runPromise(effect);
const signal = () => AbortSignal.timeout(20_000);

// This run's own Catalog ID, so nothing it lists can be another run's, local dev's or production's sandbox.
const catalogId = crypto.randomUUID();

/** The E2B sandbox stamped with a workspace's ID, looked up again while E2B's list has not shown it yet. */
async function sandboxOf(workspaceId: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const [found] = await Sandbox.list({ apiKey, query: { metadata: { cloudSweWorkspace: workspaceId } } }).nextItems();

    if (found) return found.sandboxId;
    // E2B's list takes a moment to show a new sandbox.
    await setTimeout(250);
  }

  return undefined;
}

const creationFor = (template: string) =>
  SessionCreation.parse({
    request: {
      operationId: crypto.randomUUID(),
    },
    template,
    model: { ...configuredModel, effort: 'high' },
    sessionId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });

test(
  'the real E2B adapter and template pass the shared checks, and keep working through a pause',
  { skip: !live, timeout: 300_000 },
  async () => {
    // The real template, built by bun run --cwd server e2b:template.
    const creation = creationFor('cloud-swe');
    const sandboxId = await run(provisionWorkspace(env, creation, catalogId));

    const workspace = WorkspaceRecord.parse({
      id: creation.workspaceId,
      sessionId: creation.sessionId,
      provider: 'e2b',
      sandboxId,
    });

    try {
      assert.equal(await run(waitForWorkspace(env, sandboxId)), 'running');
      assert.equal(
        await run(recoverOrProvisionWorkspace(env, creation, catalogId)),
        sandboxId,
        'a lost create is recovered',
      );

      await checkSandboxListing(env, catalogId, sandboxId);
      await checkSandboxAdapter(env, workspace);

      const home = await remoteFileInfo(env, workspace, '.', signal());
      assert.equal(home.path, '/home/user', 'commands and files run as the unprivileged user');

      const running = newCommand(workspace);

      await dispatchRemoteCommand(
        env,
        workspace,
        supervisorCommand(running, {
          command: 'sleep 12; printf "$(id -un) $(node --version | cut -d. -f1) $(pnpm --version | cut -d. -f1)"',
          cwd: home.path,
        }),
        signal(),
      );

      // The full lifecycle mid-command: renew, pause by E2B, the renewal that can't see it, then resume.
      await run(renewWorkspace(env, sandboxId, 300));
      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);
      assert.equal(await run(inspectWorkspace(env, sandboxId)), 'stopped');
      await assert.rejects(run(renewWorkspace(env, sandboxId, 300)));
      assert.equal(await run(inspectWorkspace(env, sandboxId)), 'stopped', 'a failed renewal is not a deletion');

      await run(resumeWorkspace(env, sandboxId, 300));
      assert.equal(await run(inspectWorkspace(env, sandboxId)), 'running');

      const done = await commandExited(env, workspace, running);
      assert.equal(done.kind === 'exited' && done.exitCode, 0, done.output);
      assert.match(done.output, /^user v24 \d+$/, 'the command survived the pause, on the template it was built for');

      // Reading a paused sandbox wakes it, which is how a polled command continues past E2B's hour.
      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);
      assert.equal((await remoteFileInfo(env, workspace, '.', signal())).kind, 'directory');
      assert.equal(await run(inspectWorkspace(env, sandboxId)), 'running');

      // A finished run's short deadline really shortens the sandbox's life, and it pauses rather than dies.
      await run(renewWorkspace(env, sandboxId, 5));
      const info = await Sandbox.getInfo(sandboxId, { apiKey });
      assert.equal(info.lifecycle?.onTimeout, 'pause');
      assert.ok(info.endAt.getTime() - Date.now() < 10_000);

      let state = await run(inspectWorkspace(env, sandboxId));

      for (let tries = 0; state === 'running' && tries < 30; tries++) {
        // E2B pushes no state changes, so poll it.
        await setTimeout(2000);
        state = await run(inspectWorkspace(env, sandboxId));
      }

      assert.equal(state, 'stopped', 'the sandbox paused at its short deadline');
      await checkDeletePaused(env, sandboxId);
    } finally {
      await run(deleteWorkspace(env, sandboxId));
    }

    await checkDeleteGone(env, sandboxId);
    await assert.rejects(run(resumeWorkspace(env, sandboxId, 300)), { reason: 'expired' });
    await assert.rejects(readRemoteFile(env, workspace, '/tmp/anything', signal()), { code: 'not_found' });
  },
);

test('E2B refuses an unknown template with nothing created', { skip: !live, timeout: 60_000 }, async () => {
  // A Catalog ID of this test's own, so a sandbox listed under it can only be one this refusal made.
  const refusedCatalog = crypto.randomUUID();

  await assert.rejects(run(provisionWorkspace(env, creationFor('cloud-swe-no-such-template'), refusedCatalog)), {
    reason: 'refused',
  });

  // E2B's list takes up to about half a second to show a new sandbox, so keep looking for three seconds.
  for (let attempt = 0; attempt < 12; attempt++) {
    const listed = await run(listSandboxes(env, refusedCatalog));

    for (const { sandboxId } of listed) await Sandbox.kill(sandboxId, { apiKey });
    assert.deepEqual(listed, [], 'the refused create made no sandbox');
    // A quiet period: nothing should appear in the list while E2B catches up.
    await setTimeout(250);
  }
});

test(
  'through the Worker, a command survives a pause, and a message resumes the sandbox with its processes',
  { skip: !live, timeout: 300_000 },
  async () => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-e2b-'));
    const bodies: string[] = [];
    const call = (id: string, name: string, args: ToolCall['arguments']) => ({ id, name, arguments: args });

    const calls = [
      [call('write1', 'write', { path: 'repo/note.txt', content: 'kept\n' })],
      // A checkout of the agent's own, so the app's changes and refs reads run on the real template's Git.
      [
        call('git1', 'bash', {
          command:
            'cd repo && git init -q && git add note.txt && git -c user.email=test@example.com -c user.name=Test commit -qm kept',
        }),
      ],
      [call('edit1', 'edit', { path: 'repo/note.txt', edits: [{ oldText: 'kept', newText: 'edited' }] })],
      [
        call('long', 'bash', {
          // The background process proves the sandbox's memory came back, not just its disk.
          command: 'nohup sleep 900 >/dev/null 2>&1 & echo $! > sleeper.pid; sleep 15; printf finished',
        }),
      ],
    ];

    const mf = runtime(storage, {
      bindings: {
        WORKSPACE_BACKEND: 'e2b',
        WORKSPACE_TEMPLATES: 'cloud-swe',
        MODEL_ID: model.id,
        ANTHROPIC_API_KEY: 'fake-key',
        // Fast enough that a test sees both renewals: three intervals is the deadline of an active run.
        KEEPALIVE_INTERVAL_SECONDS: '2',
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          handler: async (request) => {
            if (new URL(request.url).hostname !== 'api.anthropic.com') return forwardOutbound(request);
            const body = await request.text();
            const titled = answerTitle(body);

            if (titled) return titled;
            bodies.push(body);

            return modelAnswer(model.id, calls.shift() ?? []);
          },
        },
      },
    });

    let sandboxId: string | undefined;

    try {
      const base = await mf.ready;
      const api = (path: string, init: RequestInit = {}) => fetch(new URL(path, base), { headers, ...init });

      const post = (path: string, body: Record<string, string | typeof model>) =>
        api(path, { method: 'POST', body: JSON.stringify(body) });

      const created = await post('/v1/sessions', {
        operationId: crypto.randomUUID(),
        template: 'cloud-swe',
        model,
      });

      assert.equal(created.status, 201, await created.clone().text());
      const session = CreateSessionResponse.parse(await created.json()).session;
      const path = '/v1/sessions/' + session.id;

      const registered = await post(`/test/sessions/${session.id}/repo`, {
        url: 'https://github.com/octo/live',
        path: 'repo',
      });

      assert.equal(registered.status, 204);

      const message = async (text: string, mode = 'reject') => {
        const sent = await post(path + '/conversations/1/messages', { operationId: crypto.randomUUID(), text, mode });
        assert.equal(sent.status, 202, await sent.clone().text());
      };

      const settled = async () => {
        for (let attempt = 0; attempt < 300; attempt++) {
          const current = Session.parse(await (await api(path)).json());

          if (['completed', 'failed'].includes(current.run.kind)) return current;
          // Poll the live session until its run ends.
          await setTimeout(500);
        }

        throw new Error('The run did not settle');
      };

      const result = (callId: string) =>
        bodies.flatMap((body) => toolResults(body)).find((tool) => tool.callId === callId);

      let stamp: string | undefined;

      for (let attempt = 0; attempt < 40 && !sandboxId; attempt++) {
        const [found] = await Sandbox.list({
          apiKey,
          query: { metadata: { cloudSweWorkspace: session.workspace.id } },
        }).nextItems();

        sandboxId = found?.sandboxId;
        stamp = found?.metadata.cloudSweCatalog;

        // E2B's list takes a moment to show a new sandbox.
        if (!sandboxId) await setTimeout(250);
      }

      assert.ok(sandboxId, 'the session has a sandbox');
      assert.match(stamp ?? '', /^[0-9a-f-]{36}$/, "the Worker stamps its Catalog's ID on the sandbox");

      await message('Run the long command');

      // Wait until the long command is running, then pause under it, as E2B does at its plan's limit.
      for (let attempt = 0; !result('edit1'); attempt++) {
        if (attempt === 120) throw new Error('The edit before the long command never finished');
        // Poll the transcript until the edit lands.
        await setTimeout(250);
      }

      // The app's file reads on a real sandbox, while the run keeps it awake: each is one command in the workspace.
      const read = async (route: string) => {
        const response = await api(`${path}/${route}`);
        assert.equal(response.status, 200, await response.clone().text());

        return response.json();
      };

      const listed = DirectoryListing.parse(await read('files'));
      assert.ok(listed.entries.some((entry) => entry.path === 'repo' && entry.kind === 'directory'));
      assert.ok(!listed.entries.some((entry) => entry.name === '.cloud-swe'));
      const note = FileContent.parse(await read('files/content?path=repo/note.txt'));
      assert.deepEqual(note, { kind: 'text', path: 'repo/note.txt', size: 7, text: 'edited\n' });
      assert.deepEqual(
        FileSearchResult.parse(await read('files/search?query=NOTE')).matches.map((match) => match.path),
        ['repo/note.txt'],
      );

      const changes = Changes.parse(await read('changes?scope=uncommitted'));
      assert.deepEqual(changes.totals, { files: 1, added: 1, removed: 1 });
      assert.equal(changes.files[0]?.path, 'note.txt');
      assert.ok(changes.files[0]?.patch?.includes('-kept\n+edited\n'), changes.files[0]?.patch ?? 'no patch');
      const refs = GitRefs.parse(await read('changes/refs'));
      assert.ok(refs.head.branch && refs.head.sha, JSON.stringify(refs.head));
      assert.equal(refs.commits[0]?.subject, 'kept');

      // The long command runs, and has started its background process, before the pause lands under it.
      await waitFor(
        async () => Snapshot.parse(await read('conversations/1/snapshot')),
        ({ live: state }) => state.tools.some((tool) => tool.toolCallId === 'long' && tool.outcome.kind === 'running'),
        60_000,
      );
      await waitFor(
        async () => (await api(`${path}/files/content?path=sleeper.pid`)).status,
        (status) => status === 200,
        30_000,
      );
      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);

      // The branch only E2B takes: a message resumes the sandbox, and its open command stays open.
      await message('A follow-up while paused', 'followUp');

      const first = await settled();
      assert.equal(first.run.kind, 'completed', JSON.stringify(first.run));
      const long = result('long');
      assert.ok(long);
      assert.equal(long.isError, false, long.output);
      assert.match(long.output, /finished/);
      assert.equal(first.workspace.state, 'running');

      // The run's last tool call left E2B's 5-minute connect deadline; the final tick then cuts it to a running
      // sandbox's (three 2 s intervals here), never the 10-minute idle one, and the sandbox pauses at it rather than
      // dying. The margin covers clock skew with E2B.
      let info = await Sandbox.getInfo(sandboxId, { apiKey });

      for (let attempt = 0; info.endAt.getTime() - Date.now() > 30_000; attempt++) {
        if (attempt === 30) throw new Error('The finished run never shortened the deadline');
        // E2B pushes no state changes, so poll it.
        await setTimeout(500);
        info = await Sandbox.getInfo(sandboxId, { apiKey });
      }

      assert.equal(info.lifecycle?.onTimeout, 'pause');

      // Idle and paused at its own deadline: the next message brings back files and the process left running.
      for (let attempt = 0; (await Sandbox.getInfo(sandboxId, { apiKey })).state !== 'paused'; attempt++) {
        if (attempt === 60) throw new Error('The idle sandbox never paused at its deadline');
        // E2B pushes no state changes, so poll it.
        await setTimeout(1000);
      }

      // SandboxCap.tla's RenewResumes guess: setTimeout, the renew client activity sends, leaves a paused sandbox
      // paused. E2B may refuse it instead; either way it must not wake it.
      await Sandbox.setTimeout(sandboxId, 60_000, { apiKey }).catch(() => undefined);
      assert.equal((await Sandbox.getInfo(sandboxId, { apiKey })).state, 'paused');

      // No run is active now: a read wakes it through the Catalog and answers with the content.
      const woken = FileContent.parse(await read('files/content?path=repo/note.txt'));
      assert.deepEqual(woken, { kind: 'text', path: 'repo/note.txt', size: 7, text: 'edited\n' });
      assert.equal((await Sandbox.getInfo(sandboxId, { apiKey })).state, 'running');
      assert.equal(Session.parse(await (await api(path)).json()).run.kind, 'completed', 'the read started no run');

      // With no run and no more reads, it pauses again by itself at the idle deadline (6 s here).
      for (let attempt = 0; (await Sandbox.getInfo(sandboxId, { apiKey })).state !== 'paused'; attempt++) {
        if (attempt === 60) throw new Error('The sandbox a read woke never paused again');
        // E2B pushes no state changes, so poll it.
        await setTimeout(1000);
      }

      calls.push([call('check', 'bash', { command: 'cat repo/note.txt; kill -0 "$(cat sleeper.pid)" && echo alive' })]);
      await message('Check what survived');

      const second = await settled();
      assert.equal(second.run.kind, 'completed', JSON.stringify(second.run));
      const check = result('check');
      assert.ok(check);
      assert.equal(check.isError, false, check.output);
      assert.match(check.output, /edited/);
      assert.match(check.output, /alive/);
    } finally {
      if (sandboxId) await Sandbox.kill(sandboxId, { apiKey });
      await mf.dispose();
      await rm(storage, { recursive: true, force: true });
    }
  },
);

test(
  'a paused E2B sandbox refuses its network token without waking, and a message restores it',
  { skip: !live, timeout: 300_000 },
  async () => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-e2b-net-'));
    const host = 'api.fakeprovider.test';
    const calls = [[{ id: 'sync', name: 'bash', arguments: { command: 'true' } }]];

    const mf = runtime(storage, {
      bindings: {
        WORKSPACE_BACKEND: 'e2b',
        WORKSPACE_TEMPLATES: 'cloud-swe',
        MODEL_ID: model.id,
        ANTHROPIC_API_KEY: 'k',
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          handler: async (request) => {
            const { hostname } = new URL(request.url);

            if (hostname === host) return new WorkerResponse('ok');

            return hostname === 'api.anthropic.com'
              ? (answerTitle(await request.text()) ?? modelAnswer(model.id, calls.shift() ?? []))
              : forwardOutbound(request);
          },
        },
      },
    });

    let sandboxId: string | undefined;
    let workspaceId: string | undefined;

    try {
      const base = await mf.ready;
      const api = (path: string, method?: string, body?: Json) => callApi(base, path, method, body);
      await api('/v1/environments/dev', 'PUT', {});
      await api('/v1/environments/dev/network-secrets/KEY', 'PUT', { value: 'sk-live-value', hosts: [host] });

      const created = await api('/v1/sessions', 'POST', {
        operationId: crypto.randomUUID(),
        template: 'cloud-swe',
        environment: 'dev',
        model,
      });

      assert.equal(created.status, 201, await created.clone().text());
      const session = CreateSessionResponse.parse(await created.json()).session;

      // A fresh command syncs the environment, which installs the daemon and its config with the token.
      const message = async (text: string) => {
        const sent = await api(
          `/v1/sessions/${session.id}/conversations/${session.activeConversationId}/messages`,
          'POST',
          {
            operationId: crypto.randomUUID(),
            text,
          },
        );

        assert.equal(sent.status, 202, await sent.clone().text());
        const { runId } = OperationReceipt.parse(await sent.json());

        const ended = await waitFor(
          async () => Session.parse(await (await api(`/v1/sessions/${session.id}`)).json()),
          (current) => runEnded(current) && 'runId' in current.run && current.run.runId === runId,
          120_000,
        );

        assert.equal(ended.run.kind, 'completed', JSON.stringify(ended.run));
      };

      await message('Sync the environment');
      workspaceId = session.workspace.id;
      sandboxId = await sandboxOf(workspaceId);
      assert.ok(sandboxId, 'the session has a sandbox');

      // The agent can read the token with sudo; this is that copy, used from outside.
      const sandbox = await Sandbox.connect(sandboxId, { apiKey });
      const { token } = JSON.parse(await sandbox.files.read(EGRESS_PATHS.config, { user: 'root' }));

      const net = async () =>
        (
          await fetch(new URL(`/net/${session.id}/${host}/echo`, base), {
            headers: { [TOKEN_HEADER]: token, [NONCE_HEADER]: 'ab'.repeat(16) },
          })
        ).status;

      assert.equal(await net(), 200);

      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);
      // A cached `running` is trusted for up to 15 s.
      await waitFor(net, (status) => status === 401);
      assert.equal((await Sandbox.getInfo(sandboxId, { apiKey })).state, 'paused', 'refusing never resumed it');

      await message('Resume');
      assert.equal(await net(), 200);
    } finally {
      // A lookup that failed above is tried again, so a sandbox that listed late is still deleted.
      sandboxId ??= workspaceId === undefined ? undefined : await sandboxOf(workspaceId);

      if (sandboxId) await Sandbox.kill(sandboxId, { apiKey });
      await mf.dispose();
      await rm(storage, { recursive: true, force: true });
    }
  },
);

test(
  'a background command never keeps a real sandbox awake, survives its pauses, and a stop while paused happens at the next wake-up',
  { skip: !live, timeout: 300_000 },
  async () => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-e2b-bg-'));
    // Short, so a run's final tick comes soon after it ends.
    const KEEPALIVE_SECONDS = 20;
    const ticker = 'echo $$ > /tmp/ticker.pid; i=0; while true; do echo tick-$i; i=$((i+1)); sleep 1; done';

    const calls: ToolCall[][] = [
      [{ type: 'toolCall', id: 'start', name: 'bash_background', arguments: { command: ticker } }],
    ];

    const bodies: string[] = [];

    const mf = runtime(storage, {
      bindings: {
        WORKSPACE_BACKEND: 'e2b',
        WORKSPACE_TEMPLATES: 'cloud-swe',
        MODEL_ID: model.id,
        ANTHROPIC_API_KEY: 'k',
        KEEPALIVE_INTERVAL_SECONDS: String(KEEPALIVE_SECONDS),
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          handler: async (request) => {
            if (new URL(request.url).hostname !== 'api.anthropic.com') return forwardOutbound(request);
            const body = await request.text();
            const titled = answerTitle(body);

            if (titled) return titled;
            bodies.push(body);

            return modelAnswer(model.id, calls.shift() ?? []);
          },
        },
      },
    });

    let sandboxId: string | undefined;

    try {
      const base = await mf.ready;
      const api = (path: string, method?: string, body?: Json) => callApi(base, path, method, body);
      const read = async () => Session.parse(await (await api(`/v1/sessions/${session.id}`)).json());

      const created = await api('/v1/sessions', 'POST', {
        operationId: crypto.randomUUID(),
        template: 'cloud-swe',
        model,
      });

      assert.equal(created.status, 201, await created.clone().text());
      const session = CreateSessionResponse.parse(await created.json()).session;

      const message = async (text: string) => {
        const path = `/v1/sessions/${session.id}/conversations/${session.activeConversationId}/messages`;
        const sent = await api(path, 'POST', { operationId: crypto.randomUUID(), text });
        assert.equal(sent.status, 202, await sent.clone().text());
        const { runId } = OperationReceipt.parse(await sent.json());

        const ended = await waitFor(read, (s) => runEnded(s) && 'runId' in s.run && s.run.runId === runId, 120_000);
        assert.equal(ended.run.kind, 'completed', JSON.stringify(ended.run));
      };

      const output = async (commandId: string) => {
        const response = await api(`/v1/sessions/${session.id}/background-commands/${commandId}/output`);
        assert.equal(response.status, 200, await response.clone().text());

        return BackgroundOutput.parse(await response.json());
      };

      const lastTick = (text: string) =>
        Math.max(-1, ...[...text.matchAll(/tick-(\d+)/g)].map((match) => Number(match[1])));

      for (let attempt = 0; !sandboxId; attempt++) {
        if (attempt === 60) throw new Error('The session never got a sandbox');

        const [found] = await Sandbox.list({
          apiKey,
          query: { metadata: { cloudSweWorkspace: session.workspace.id } },
        }).nextItems();

        sandboxId = found?.sandboxId;

        // E2B lists a new sandbox a moment after creating it; each look is an API call.
        if (!sandboxId) await setTimeout(1000);
      }

      await message('Start the ticker');
      const afterRun = Date.now();
      const [started] = (await read()).backgroundCommands;
      assert.ok(started);

      // Nothing reads the command after its run but the run's final tick, which refreshes it once more.
      const refreshed = await waitFor(
        read,
        (s) => Date.parse(s.backgroundCommands[0]?.checkedAt ?? '') > afterRun,
        KEEPALIVE_SECONDS * 3000,
      );

      assert.equal(refreshed.backgroundCommands[0]?.state, 'running');
      // The final tick cut the deadline to a running sandbox's (one minute here); its refresh of the command then
      // connected, which E2B raises to at least 5 minutes. Nothing pushes it further, so it never gets the 10-minute
      // idle deadline. The margin covers clock skew with E2B.
      const info = await Sandbox.getInfo(sandboxId, { apiKey });
      assert.ok(info.endAt.getTime() - Date.now() <= 330_000, 'the command kept no deadline');

      // Asleep: the output route returns the saved tail and doesn't wake the sandbox.
      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);
      const asleep = await output(started.id);
      assert.equal(asleep.live, false);
      assert.equal((await Sandbox.getInfo(sandboxId, { apiKey })).state, 'paused', 'reading never resumed it');

      // A message wakes it, and the ticks continue from where the pause froze them.
      calls.push([{ type: 'toolCall', id: 'read', name: 'bash_output', arguments: { id: started.id } }]);
      await message('Read the ticker');
      const result = toolResults(bodies.at(-1) ?? '').find(({ callId }) => callId === 'read');
      assert.ok(result && !result.isError, result?.output);
      assert.match(result.output, /: running\./);
      assert.ok(lastTick(result.output) > lastTick(asleep.text), result.output);
      // Asleep again: a stop is marked without waking it, and happens when the next message does.
      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);
      const stopped = await api(`/v1/sessions/${session.id}/background-commands/${started.id}/stop`, 'POST', {});
      assert.equal(stopped.status, 200, await stopped.clone().text());
      const marked = BackgroundCommand.parse(await stopped.json());
      assert.equal(marked.state === 'running' && marked.stopping, true);
      assert.equal((await Sandbox.getInfo(sandboxId, { apiKey })).state, 'paused', 'the stop never resumed it');

      await message('Wake up');
      let ended = await output(started.id);

      // Checked once a second: each live read is a call into the sandbox.
      for (let attempt = 0; ended.command.state !== 'exited'; attempt++) {
        if (attempt === 30) throw new Error(`The stop never landed: ${JSON.stringify(ended.command)}`);
        // Once a second: each live read is a call into the sandbox.
        await setTimeout(1000);
        ended = await output(started.id);
      }

      assert.deepEqual(ended.command.state === 'exited' && [ended.command.termination, ended.command.stoppedBy], [
        'stopped',
        'user',
      ]);

      const sandbox = await Sandbox.connect(sandboxId, { apiKey });

      const check = await sandbox.commands.run(
        'kill -0 "$(cat /tmp/ticker.pid)" 2>/dev/null && echo alive || echo gone',
      );

      assert.equal(check.stdout.trim(), 'gone');
    } finally {
      if (sandboxId) await Sandbox.kill(sandboxId, { apiKey });
      await mf.dispose();
      await rm(storage, { recursive: true, force: true });
    }
  },
);
