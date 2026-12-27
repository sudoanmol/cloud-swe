// The benchmark's tasks: where they come from, which ones we run, and what each needs.

import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { arch } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { ROOT, STATE, sh } from './shell.ts';

const SOURCE = 'https://github.com/harbor-framework/terminal-bench-2-1.git';

// Terminal-Bench 2.1. Moving it makes older results incomparable.
const COMMIT = '12b7565679ce5006230b820666353673a133db93';
const CHECKOUT = join(STATE, `terminal-bench-2-1-${COMMIT.slice(0, 8)}`);

/** The most memory a task may ask for: the machine that runs scored tasks has 8 GB in all. */
const MAX_MEMORY_MB = 4096;

/** What `chosen` runs, easy to hard, with why each is in. Compare two harnesses only on the same list. */
export const CHOSEN: Readonly<Record<string, string>> = {
  'fix-git': 'easy: a few Git commands, so it shows what a minimal chat costs',
  'cobol-modernization': 'easy: read one program closely, write another',
  'overfull-hbox': 'easy to state: many small edits, each checked by a build',
  'log-summary-date-ranges': 'medium: one short script over many files',
  'regex-log': 'medium: one hard file and no tests given, so it rewards checking its own work',
  'multi-source-data-merger': 'medium: three formats, a strict output, input outside the working folder',
  'kv-store-grpc': 'medium: install packages, generate code, leave a server running',
  'hf-model-inference': 'medium: a large download and a service; also has an arm64 image',
  'pypi-server': 'medium: package, build, serve and install back',
  'sanitize-git-repo': 'medium: search a real repository and edit only what matches',
  'build-pmars': 'medium: get a source package, change its build, install the result',
  'sqlite-with-gcov': 'medium: a long build with a lot of output',
  'query-optimize': 'medium: slow commands, so tool time counts',
  'headless-terminal': 'medium: write one class against an interface',
  'cancel-async-tasks': 'hard: short code with one subtle case most answers miss',
  'fix-code-vulnerability': 'hard: read a 4,000-line file, make small edits, run its tests',
  'llm-inference-batching-scheduler': 'hard: a long statement, then measure and improve',
  'schemelike-metacircular-eval': 'medium by label: a long chat of edits and test runs',
  'make-mips-interpreter': 'hard: the longest chat, with a large source tree to read',
};

const Env = z.record(z.string(), z.string()).default({});

const TaskFile = z.object({
  metadata: z.object({ difficulty: z.string(), category: z.string() }),
  agent: z.object({ timeout_sec: z.number().positive() }),
  verifier: z.object({ timeout_sec: z.number().positive(), env: Env }),
  environment: z.object({
    docker_image: z.string().min(1),
    cpus: z.number().positive(),
    memory_mb: z.number().positive(),
    storage_mb: z.number().positive(),
    env: Env,
  }),
  solution: z.object({ env: Env }).default({ env: {} }),
});

export type Task = z.output<typeof TaskFile> & { id: string; folder: string };

/** Fetches the pinned commit once. A download cut short leaves no commit checked out, and is made again. */
async function download() {
  if (existsSync(join(CHECKOUT, '.complete'))) return;
  await rm(CHECKOUT, { recursive: true, force: true });
  await sh(['git', 'init', '--quiet', CHECKOUT]);
  await sh(['git', '-C', CHECKOUT, 'fetch', '--quiet', '--depth', '1', SOURCE, COMMIT]);
  await sh(['git', '-C', CHECKOUT, 'checkout', '--quiet', 'FETCH_HEAD']);
  await Bun.write(join(CHECKOUT, '.complete'), COMMIT);
}

async function readTask(id: string): Promise<Task> {
  const folder = join(CHECKOUT, 'tasks', id);

  return { id, folder, ...TaskFile.parse(Bun.TOML.parse(await readFile(join(folder, 'task.toml'), 'utf8'))) };
}

export async function allTasks(): Promise<Task[]> {
  await download();
  const entries = await readdir(join(CHECKOUT, 'tasks'), { withFileTypes: true });
  const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);

  return Promise.all(ids.toSorted().map(readTask));
}

/** The named tasks, in the order given; `chosen` stands for the list above. */
export async function namedTasks(names: readonly string[]): Promise<Task[]> {
  if (names.length === 0) throw new Error('Name the tasks to run, or `chosen` for the list in scripts/eval/tasks.ts');
  const tasks = new Map((await allTasks()).map((task) => [task.id, task]));

  return names
    .flatMap((name) => (name === 'chosen' ? Object.keys(CHOSEN) : [name]))
    .map((id) => {
      const task = tasks.get(id);

      if (!task) throw new Error(`Terminal-Bench 2.1 has no task ${id}`);

      return task;
    });
}

const MACHINE = arch() === 'x64' ? 'amd64' : arch();

const HubTag = z.object({ images: z.array(z.object({ architecture: z.string(), size: z.number() })) });

export type ImageInfo = { architectures: string[]; megabytes: number };

/** The image's architectures and download size. Docker Hub's own API, because reading a manifest counts as a pull. */
export async function imageInfo(task: Task): Promise<ImageInfo> {
  const [repository, tag] = task.environment.docker_image.split(':');
  const response = await fetch(`https://hub.docker.com/v2/repositories/${repository}/tags/${tag}`);

  if (!response.ok) throw new Error(`Docker Hub answered ${response.status} about ${task.environment.docker_image}`);
  const images = HubTag.parse(await response.json()).images.filter((image) => image.architecture !== 'unknown');

  return {
    architectures: images.map((image) => image.architecture),
    megabytes: Math.ceil(((images.find((image) => image.architecture === MACHINE) ?? images[0])?.size ?? 0) / 1e6),
  };
}

/** Why this machine can't run the task, or undefined when it can. Emulation would make its times and limits wrong. */
export function unusable(task: Task, { architectures }: ImageInfo): string | undefined {
  if (task.environment.memory_mb > MAX_MEMORY_MB) return `needs ${task.environment.memory_mb} MB of memory`;

  if (!architectures.includes(MACHINE)) return `its image is ${architectures.join(' and ')} only, this is ${MACHINE}`;

  return undefined;
}

/** The commit under test, marked when the tree has changes, whose results nobody could repeat. */
export async function harnessCommit(): Promise<string> {
  const head = (await sh(['git', '-C', ROOT, 'rev-parse', '--short=12', 'HEAD'])).trim();

  return (await sh(['git', '-C', ROOT, 'status', '--porcelain'])).trim() === '' ? head : `${head}-dirty`;
}
