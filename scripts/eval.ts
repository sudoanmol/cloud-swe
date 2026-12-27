// Runs Terminal-Bench 2.1 tasks through the real server, one at a time, each in a container of its own, and compares the
// results. How to use it: "Benchmark" in server/AGENTS.md.

import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { loadavg } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

import { MODEL_IDS, ModelChoice, ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

import { SETTINGS } from '../server/src/env.ts';
import { failureMessage } from '../server/src/sessions/failures.ts';
import { type Chat, createChat, freePort, runChat, startServer } from './eval/chat.ts';
import {
  askDouble,
  type Box,
  buildTools,
  leftovers,
  prepareImage,
  removeAll,
  removeBoxes,
  score,
  startBox,
} from './eval/container.ts';
import { createNetwork, IS_LINUX, proveIsolation, requireIsolation } from './eval/network.ts';
import { chatNumbers, readResults, report, Result } from './eval/results.ts';
import { attempt, sh, STATE, stopStarting } from './eval/shell.ts';
import { allTasks, CHOSEN, harnessCommit, imageInfo, namedTasks, type Task, unusable } from './eval/tasks.ts';

const USAGE = `bun scripts/eval.ts <command>
  list                          every task, and why this machine can or can't run it
  oracle <task …|chosen>        each task's own solution instead of a model: must score 1
  isolation <host:port …>       proves a task can't reach these, nor this machine (Linux)
  run <task …|chosen>           a model through the server; needs --max-cost-usd and the provider's key
  report <results.jsonl …>      the table, one column per tag, variant, model and commit
  clean                         removes what runs left, images too, and lists the rest`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: 'string', default: 'claude-sonnet-5-6' },
    effort: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    'harness-tag': { type: 'string', default: 'pi-durable' },
    variant: { type: 'string', default: 'default' },
    // Seconds; the task's own limit without it.
    timeout: { type: 'string' },
    'max-cost-usd': { type: 'string' },
    'server-env': { type: 'string', multiple: true, default: [] },
    'keep-images': { type: 'boolean', default: false },
    'local-unprotected': { type: 'boolean', default: false },
  },
});

const [command, ...names] = positionals;
const PASS = new Date().toISOString().replace(/[:.]/g, '-');
const KEY = { anthropic: 'ANTHROPIC_API_KEY', google: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY' } as const;
// The servers' data folders.
const SCRATCH = join(STATE, 'scratch');
const scratchFolders = new Set<string>();
// Ends the servers of tasks in progress; at most one.
const servers = new Set<{ stop: () => Promise<void> }>();

async function cleanUpTask() {
  for (const server of servers) await server.stop();
  servers.clear();
  await removeBoxes();
  for (const folder of scratchFolders) await rm(folder, { recursive: true, force: true });
  scratchFolders.clear();
}

async function cleanUp(images: boolean) {
  await cleanUpTask();
  await removeAll({ images });
  await rm(SCRATCH, { recursive: true, force: true });
  const left = await leftovers();
  console.log(left.length === 0 ? 'Nothing is left in Docker.' : `Left in Docker:\n  ${left.join('\n  ')}`);
}

// Only one process can listen here, and the system frees it however that one ends.
const LOCK_PORT = 47_391;

/** One benchmark at a time on a machine, of any checkout: a second would clean away the first's containers and rules. */
const takeLock = () =>
  new Promise<void>((resolve, reject) => {
    const lock = createServer()
      .once('error', () =>
        reject(new Error(`Another benchmark is running here, or something else uses port ${LOCK_PORT}`)),
      )
      .listen(LOCK_PORT, '127.0.0.1', () => resolve());
    lock.unref();
  });

/** Does `work` on the benchmark's network, and removes everything afterwards however it ends. */
async function withNetwork(work: () => Promise<void>) {
  await takeLock();
  // What an earlier run that was killed left behind.
  await removeAll({ images: false });
  await rm(SCRATCH, { recursive: true, force: true });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      stopStarting();
      console.log(`\n${signal}: cleaning up`);
      void cleanUp(!flags['keep-images']).finally(() => process.exit(130));
    });
  }

  try {
    await buildTools();
    await createNetwork();
    await work();
  } finally {
    await cleanUp(!flags['keep-images']);
  }
}

async function newScratch() {
  await mkdir(SCRATCH, { recursive: true });
  const folder = await mkdtemp(join(SCRATCH, 'task-'));
  scratchFolders.add(folder);

  return folder;
}

async function newSandbox() {
  const port = await freePort();

  return { port, token: randomBytes(32).toString('hex'), url: `http://127.0.0.1:${port}` };
}

async function resultsFolder(name: string) {
  const folder = join(STATE, 'results', PASS, name);
  await mkdir(folder, { recursive: true });

  return folder;
}

async function list() {
  const tasks = await allTasks();

  const rows = await Promise.all(
    tasks.map(async (task) => {
      const info = await imageInfo(task);
      const { cpus, memory_mb: memory } = task.environment;
      const needs = `${memory} MB, ${cpus} CPU, ${info.architectures.join('+')}, ${info.megabytes} MB image`;
      const reason = unusable(task, info);

      return `${reason ? 'no ' : 'yes'}  ${task.id} (${task.metadata.difficulty}; ${needs})${reason ? `: ${reason}` : ''}`;
    }),
  );

  console.log(rows.join('\n'));
  console.log(`\n${rows.filter((row) => row.startsWith('yes')).length} of ${rows.length} can run here.\n\nchosen:`);
  for (const [id, why] of Object.entries(CHOSEN)) console.log(`  ${id}: ${why}`);
}

/** Runs the task's own solution the way the agent's commands run: started by the double, with its proxy and login shell. */
async function solve(box: Box, task: Task) {
  const root = `/workspaces/${box.workspaceId}`;
  await askDouble(box, 'PUT', root, {});
  await sh(['docker', 'cp', join(task.folder, 'solution'), `${box.name}:/solution`]);
  const variables = Object.entries(task.solution.env).map(([name, value]) => `export ${name}='${value}';`);
  const script = `cd ${box.workdir}; ${variables.join(' ')} bash /solution/solve.sh`;
  const started = await askDouble(box, 'POST', `${root}/commands`, {
    command: `(${script}) > /tmp/oracle.log 2>&1; echo $? > /tmp/oracle.exit`,
  });

  if (!started.ok) throw new Error(`The double answered ${started.status}`);
  const deadline = Date.now() + task.agent.timeout_sec * 1000;

  while ((await attempt(['docker', 'exec', box.name, 'test', '-s', '/tmp/oracle.exit'])).code !== 0) {
    if (Date.now() > deadline) throw new Error(`${task.id}'s solution didn't end in ${task.agent.timeout_sec} s`);
    await Bun.sleep(1000);
  }

  return sh(['docker', 'exec', box.name, 'cat', '/tmp/oracle.log', '/tmp/oracle.exit']);
}

async function oracle() {
  const tasks = await namedTasks(names);
  const failed: string[] = [];

  await withNetwork(async () => {
    for (const task of tasks) {
      const folder = await resultsFolder(`oracle-${task.id}`);

      try {
        await prepareImage(task, await imageInfo(task));
        const startedAt = Date.now();
        const sandbox = await newSandbox();
        const scratch = await newScratch();
        const box = await startBox({ task, workspaceId: crypto.randomUUID(), scratch, ...sandbox });
        await Bun.write(join(folder, 'solution.log'), await solve(box, task));
        const { reward } = await score(box, task, join(folder, 'tests.log'));
        console.log(`${task.id}: ${reward} in ${Math.round((Date.now() - startedAt) / 1000)} s`);
        if (reward !== 1) failed.push(task.id);
      } catch (error) {
        console.log(`${task.id}: ${String(error)}`);
        failed.push(task.id);
      } finally {
        await cleanUpTask();
      }
    }
  });

  if (failed.length > 0)
    throw new Error(`Not solved by their own solution: ${failed.join(', ')}. Logs: ${STATE}/results`);
}

const message = (box: Box, instruction: string) => `${instruction.trim()}

---
About this machine: the task is in ${box.workdir}. ${box.shared} is the same folder, and the only name of it your file tools (read, write, edit) accept, also as \`${basename(box.shared)}/…\`; commands can use either. You are root and can reach the internet. There is no repository to clone or push. Nobody can answer questions, so decide for yourself and finish the task. When you are done it is checked in this machine as you leave it: keep any service it asks for running.`;

const NAME_VALUE = /^([A-Z][A-Z0-9_]*)=(.*)$/s;

const RunFlags = z.object({
  repeat: z.coerce.number().int().positive(),
  timeout: z.coerce.number().positive().optional(),
  'max-cost-usd': z.coerce.number({ error: '--max-cost-usd is required' }).positive(),
  'harness-tag': z.string().min(1),
  variant: z.string().min(1),
});

/** Checks a run's flags before anything starts, and takes the secrets out of what any child process inherits. */
function runSettings() {
  const checked = RunFlags.safeParse(flags);

  if (!checked.success) throw new Error(z.prettifyError(checked.error));
  const provider = ModelProvider.options.find((one) => MODEL_IDS[one].some((id) => id === flags.model));
  const model = ModelChoice.safeParse({ provider, id: flags.model, effort: flags.effort });

  if (!provider || !model.success) throw new Error(`No model ${flags.model} with effort ${flags.effort ?? 'default'}`);
  const key = process.env[KEY[provider]];

  if (!key) throw new Error(`Set ${KEY[provider]} in the environment`);

  const experiment = flags['server-env'].map((pair) => {
    const [, name = '', value = ''] = NAME_VALUE.exec(pair) ?? [];

    // A flag is in the process list and in the results.
    if (!name || /KEY|SECRET|TOKEN|HEADERS/.test(name))
      throw new Error('--server-env takes NAME=VALUE, never a secret');
    if (!SETTINGS.includes(name)) throw new Error(`The server has no setting ${name}`);

    return [name, value] as const;
  });

  const tracing = Object.entries(process.env).flatMap(([name, value]) =>
    name.startsWith('OTEL_') && value ? [[name, value] as const] : [],
  );

  for (const name of [...Object.values(KEY), ...tracing.map(([one]) => one)]) delete process.env[name];

  const env = {
    ...Object.fromEntries([...tracing, ...experiment]),
    [KEY[provider]]: key,
    OTEL_HARNESS_TAG: checked.data['harness-tag'],
    EVAL_VARIANT: checked.data.variant,
  };

  return { ...checked.data, model: model.data, env };
}

type Settings = ReturnType<typeof runSettings>;

// The provider refused the key or the account, which says nothing of the harness: not scored, and nothing runs after it.
const REFUSED = /^failed: (?:auth|billing)/;
/**
 * Whether the provider was down for longer than a run asks it again, which says nothing of the harness either. The next
 * task may find it back. A fault of the server's own has the code `internal` too, so the words decide.
 */
const wasDown = ({ session: { run } }: Chat) =>
  run.kind === 'failed' &&
  (['overloaded', 'rate_limited', 'internal'] as const).some((code) => run.message === failureMessage(code));

async function runTask(task: Task, repeat: number, settings: Settings, commit: string): Promise<Result> {
  const folder = await resultsFolder(`${task.id}-${repeat}`);
  const scratch = await newScratch();
  const [loadBefore = 0] = loadavg();
  const startedAt = new Date().toISOString();
  let chat: Chat | undefined;
  let tests: { reward: number | null; timedOut: boolean } = { reward: null, timedOut: false };
  let ended = 'cancelled';

  try {
    const sandbox = await newSandbox();

    const server = await startServer({
      dataDir: join(scratch, 'data'),
      log: join(folder, 'server.log'),
      sandbox,
      env: { ...settings.env, EVAL_TASK_ID: task.id },
    });

    servers.add(server);

    const { box, session } = await createChat(server, settings.model, (workspaceId) =>
      startBox({ task, workspaceId, scratch, ...sandbox }),
    );

    const instruction = await Bun.file(join(task.folder, 'instruction.md')).text();
    const limit = (settings.timeout ?? task.agent.timeout_sec) * 1000;
    chat = await runChat(server, session, message(box, instruction), limit);
    ({ ended } = chat);
    await Bun.write(join(folder, 'chat.json'), JSON.stringify(chat, null, 1));
    // Before the tests: it would otherwise let the sandbox pause under them.
    await server.stop();
    servers.delete(server);
    if (!REFUSED.test(ended) && !wasDown(chat)) tests = await score(box, task, join(folder, 'tests.log'));
  } catch (error) {
    ended = `error: ${error instanceof Error ? error.message : 'unknown'}`;
  } finally {
    await cleanUpTask();
  }

  const [loadAfter = 0] = loadavg();

  return Result.parse({
    pass: PASS,
    startedAt,
    task: task.id,
    repeat,
    model: settings.model.id,
    effort: chat?.session.model.effort ?? settings.model.effort ?? 'high',
    commit,
    tag: settings['harness-tag'],
    variant: settings.variant,
    settings: flags['server-env'],
    reward: tests.reward,
    ended,
    testsTimedOut: tests.timedOut,
    ...chatNumbers(chat),
    load: [loadBefore, loadAfter],
  } satisfies z.input<typeof Result>);
}

async function run() {
  const settings = runSettings();
  const tasks = await namedTasks(names);
  const commit = await harnessCommit();

  if (!IS_LINUX && !flags['local-unprotected'])
    throw new Error(
      "Off Linux nothing keeps a task's container from this machine and its network. Add --local-unprotected to accept that",
    );
  const infos = new Map(await Promise.all(tasks.map(async (task) => [task, await imageInfo(task)] as const)));
  const file = join(STATE, 'results', PASS, 'results.jsonl');
  const done: Result[] = [];
  const spent = () => done.reduce((total, { usage }) => total + (usage?.cost.total ?? 0), 0);

  await withNetwork(async () => {
    if (IS_LINUX) await requireIsolation();

    // Whole passes, so a run that stops at its budget still has the same tasks in every full one.
    for (let repeat = 1; repeat <= settings.repeat; repeat++) {
      for (const [task, info] of infos) {
        if (spent() >= settings['max-cost-usd']) {
          console.log(`Stopped: $${spent().toFixed(2)} spent of $${settings['max-cost-usd']}`);

          return;
        }

        await prepareImage(task, info);
        const result = await runTask(task, repeat, settings, commit);
        done.push(result);
        await appendFile(file, `${JSON.stringify(result)}\n`);

        const cost = result.usage?.cost.total.toFixed(3) ?? 'unknown';
        const time = Math.round(result.wallMs / 1000);
        console.log(
          `${task.id} #${repeat}: reward ${result.reward}, ${result.ended}, $${cost}, ${result.turns} turns, ${time} s`,
        );

        // The next task would fail the same way, and might still be billed.
        if (result.ended.startsWith('error') || REFUSED.test(result.ended)) throw new Error(`Stopped after ${task.id}`);
      }
    }
  }).finally(() => {
    if (done.length > 0) console.log(`\n${report(done)}\n\nResults: ${file}`);
  });
}

async function isolation() {
  if (!IS_LINUX)
    throw new Error("This check is for Linux: off it Docker runs in a virtual machine our rules don't reach");

  await withNetwork(async () => {
    await proveIsolation(names);
    console.log('A task reaches the internet and none of these. `run` may start until this machine restarts.');
  });
}

const COMMANDS: Record<string, () => Promise<void>> = {
  list,
  oracle,
  isolation,
  run,
  report: async () => console.log(report(await readResults(names))),
  clean: async () => {
    await takeLock();
    await cleanUp(true);
    console.log(`Docker's build cache and ${STATE} (tasks, results) stay.`);
  },
};

const chosen = command === undefined ? undefined : COMMANDS[command];

if (!chosen) {
  console.error(USAGE);
  process.exit(2);
}

try {
  await chosen();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
