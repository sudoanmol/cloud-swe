/**
 * Path: server/test/background-recovery.test.ts
 * Used by: bun run test.
 * Purpose: Background command failure and recovery on the Docker sandbox: unconfirmed dispatch, tracking after a restart, long pause vs killed supervisor silence, and deleted sandbox notice.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import type { Session } from '@cloud-swe/protocol';
import { BackgroundOutput } from '@cloud-swe/protocol/background';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, model, waitFor } from './rig.ts';
import { sandboxFile, sandboxRun } from './sandbox-reader.ts';

const FAST_BG = {
  COMMAND_SILENCE_MS: '2500',
  COMMAND_STOP_MS: '1500',
  COMMAND_CONFIRM_MS: '800',
  BACKGROUND_START_WAIT_MS: '1500',
  SANDBOX_STATE_CACHE_MS: '200',
};

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

const call = (name: string, args: Call['arguments']): Call => ({ id: crypto.randomUUID(), name, arguments: args });

const background = (command: string) => call('bash_background', { command });

function script(rig: Rig, ...steps: Call[][]) {
  rig.setAnswer(() => modelAnswer(model.id, steps.shift() ?? []));
}

const commands = async (rig: Rig, id: string) => (await rig.session(id)).backgroundCommands;

async function output(rig: Rig, session: Session, commandId: string) {
  const response = await rig.api(`/v1/sessions/${session.id}/background-commands/${commandId}/output`);
  assert.equal(response.status, 200, await response.clone().text());

  return BackgroundOutput.parse(await response.json());
}

const lastResults = (rig: Rig) => toolResults(rig.bodies.at(-1) ?? '');

async function run(rig: Rig, session: Session, ...steps: Call[][]) {
  script(rig, ...steps);
  await rig.accepted(await rig.send(session.id, 'go'));
  const done = await rig.settled(session.id);
  assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));

  return done;
}

test(
  'a start whose dispatch never arrived never runs and ends lost; a restart keeps tracking a running one',
  { timeout: 90_000 },
  async () => {
    const rig = await lifecycleRig(FAST_BG);

    try {
      const session = await rig.create();
      let dropped = 0;

      rig.setIntercept(({ path, body }) => {
        if (!path.endsWith('/commands') || !body.includes('counter.txt')) return undefined;
        dropped++;

        return new Response('lost before it ran', { status: 503 });
      });

      await run(rig, session, [background('echo ran >> counter.txt')]);
      assert.equal(dropped, 1);
      assert.match(lastResults(rig).at(-1)?.output ?? '', /starting/);
      const [unconfirmed] = await commands(rig, session.id);
      assert.ok(unconfirmed);

      // One look, long after the configured 2.5 s silence limit, as the app's or a keep-alive tick's would be.
      await setTimeout(3_200);
      const lost = await output(rig, session, unconfirmed.id);

      assert.match(lost.command.state === 'lost' ? lost.command.reason : '', /couldn't be confirmed/);
      assert.equal(await sandboxFile(session.workspace.id, 'counter.txt'), undefined, 'it never ran');
      assert.equal(dropped, 1, 'and was never sent again');

      await run(rig, session, [background('sleep 2; echo finished')]);
      const [later] = await commands(rig, session.id);
      assert.ok(later);
      await rig.restart();

      const finished = await waitFor(
        () => output(rig, session, later.id),
        (read) => read.command.state === 'exited',
      );

      assert.equal(finished.command.state === 'exited' && finished.command.exitCode, 0);
      assert.equal(finished.text, 'finished\n');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a long pause is not silence, a killed supervisor ends its command lost, and a deleted sandbox ends it with a notice to the agent',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig(FAST_BG);

    try {
      const session = await rig.create();
      const id = session.workspace.id;
      await run(rig, session, [background('while true; do echo tick; sleep 0.2; done')]);
      const [ticking] = await commands(rig, session.id);
      assert.ok(ticking);
      await output(rig, session, ticking.id);

      await rig.sandbox(id, '/stop', '{}');
      // Asleep for longer than the configured 2.5 s silence limit, so the next look comes after a real gap.
      await setTimeout(3_200);
      const asleep = await output(rig, session, ticking.id);
      assert.equal(asleep.live, false);

      // A message wakes it, as in real use; its keep-alive tick is the first look after the gap.
      await run(rig, session);
      const resumed = await output(rig, session, ticking.id);
      assert.deepEqual(
        [resumed.live, resumed.command.state],
        [true, 'running'],
        'a wake-up past the silence limit is not silence',
      );

      // Wait for the ticking command to print more after the wake-up.
      const growing = await waitFor(
        () => output(rig, session, ticking.id),
        (read) => read.command.state === 'running' && read.outputBytes > asleep.outputBytes,
      );

      assert.equal(growing.command.state, 'running');

      // Its last heartbeats before dying come after the server's last look, so the next look sees progress it never
      // saw: that alone must not count as alive.
      await setTimeout(300);

      // The image has no pkill. The supervisor's command line holds its script, newlines included; the bracket keeps
      // this script's own command line from matching.
      const supervisor = `[i]nput-type=module.*${ticking.id}`;

      const kill = await sandboxRun(
        id,
        `for d in /proc/[0-9]*; do tr '\\0\\n' '  ' < $d/cmdline 2>/dev/null | grep -q '${supervisor}' && kill -9 \${d#/proc/} && echo killed; done`,
      );

      assert.match(kill.output, /killed/);

      // Past the configured 2.5 s silence limit, so a single look must end the dead command.
      await setTimeout(3_200);
      const silent = await output(rig, session, ticking.id);

      assert.match(
        silent.command.state === 'lost' ? silent.command.reason : '',
        /stopped reporting/,
        'one look long after its supervisor died ends it',
      );

      await run(rig, session, [background('sleep 600 # the server')]);
      const [server] = await commands(rig, session.id);
      assert.ok(server);

      const deleted = await fetch(new URL(`/workspaces/${id}`, process.env.DOCKER_SANDBOX_URL), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN },
      });

      assert.equal(deleted.status, 200);

      // Reading its output finds the sandbox gone and ends it, before any message replaces the sandbox.
      const ended = (await output(rig, session, server.id)).command;
      assert.equal(ended.state, 'lost');
      assert.match(ended.state === 'lost' ? ended.reason : '', /sandbox was deleted/);

      // The next message replaces the sandbox, and the agent still hears which commands ended with it.
      await run(rig, session);
      const notice = rig.bodies.find((body) => body.includes('ended with the old sandbox'));
      assert.ok(notice?.includes(`sleep 600 # the server (background command ${server.id})`));
    } finally {
      await rig.close();
    }
  },
);
