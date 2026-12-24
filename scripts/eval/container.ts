// One task's container: the task's own image running the unchanged sandbox double (server/test/support/sandbox.ts).

import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { z } from 'zod';

import { quote } from '../../server/src/lib/text.ts';
import { DNS, EXEC_IMAGE, LABEL, NETWORK, TOOLS_IMAGE } from './names.ts';
import { IS_LINUX, removeFirewall, requireFirewall } from './network.ts';
import { attempt, ROOT, sh, STATE } from './shell.ts';
import { type ImageInfo, type Task, unusable } from './tasks.ts';

const TOOLS = '/opt/cloud-swe-eval';
const DOUBLE = join(STATE, 'sandbox.mjs');

// Images `run` and `oracle` pulled, so `clean` removes those and no image that was here before.
const PULLED = join(STATE, 'pulled-images');
const lines = (output: string) => output.split('\n').filter((line) => line !== '');

/** Builds what every task's container is given: the tools, and the double as one file, since images have no packages. */
export async function buildTools() {
  await mkdir(STATE, { recursive: true });
  const build = ['docker', 'build', '--quiet', '--label', LABEL];
  await sh([...build, '--target', 'cswe-exec', '--tag', EXEC_IMAGE, ROOT]);
  const recipe = Bun.file(join(import.meta.dirname, 'tools.Dockerfile')).stream();
  await sh([...build, '--build-arg', `EXEC_IMAGE=${EXEC_IMAGE}`, '--tag', TOOLS_IMAGE, '-'], { stdin: recipe });

  const built = await Bun.build({
    entrypoints: [join(ROOT, 'server/test/support/sandbox.ts')],
    target: 'node',
    format: 'esm',
  });

  await Bun.write(DOUBLE, built.outputs[0] ?? '');
}

const isHere = async (image: string) => (await attempt(['docker', 'image', 'inspect', image], {}, true)).code === 0;

const pulledImages = async () => (existsSync(PULLED) ? lines(await readFile(PULLED, 'utf8')) : []);

/** Where Docker keeps everything on this machine, and how much memory it may take. */
async function dockerHost() {
  const info = await sh(['docker', 'info', '--format', '{{.MemTotal}} {{.DockerRootDir}}']);
  const [total = '0', folder = '/'] = info.trim().split(' ');

  return { total: Number(total), folder: IS_LINUX ? folder : '/' };
}

async function freeMegabytes(folder: string) {
  const { bavail, bsize } = await statfs(folder);

  return Math.floor((bavail * bsize) / 1e6);
}

// Docker sets no limit on what a container writes, and whatever else runs here needs the disk too.
const DISK_FLOOR = 3000;
const watches = new Set<ReturnType<typeof setInterval>>();

/** Kills a container that fills the disk. Its task then counts as not solved. */
async function watchDisk(name: string) {
  const { folder } = await dockerHost();

  const watch = setInterval(() => {
    void freeMegabytes(folder).then(async (free) => {
      if (free >= DISK_FLOOR || !watches.delete(watch)) return;
      clearInterval(watch);
      console.log(`Only ${free} MB of disk are free: the task's container is killed`);
      await attempt(['docker', 'kill', name], {}, true);
    });
  }, 3000);

  watches.add(watch);
}

/** Refuses a task this machine has no room for: a container that swaps or fills the disk hurts whatever else runs here. */
async function requireRoom(task: Task, { megabytes }: ImageInfo, pulled: boolean) {
  const { memory_mb: memory, storage_mb: storage } = task.environment;
  const { total, folder } = await dockerHost();

  // Docker's machine on a Mac is a virtual one that doesn't say how much it has free, only how much it may take.
  const available = IS_LINUX
    ? Number(/^MemAvailable:\s+(\d+)/m.exec(await readFile('/proc/meminfo', 'utf8'))?.[1]) / 1024
    : total / 1024 ** 2;

  if (!(available >= memory + 1024))
    throw new Error(`${task.id} needs ${memory} MB and 1 GB to spare; ${Math.floor(available)} MB are available`);

  // An image takes about three times its download, and the download is kept while it unpacks.
  const needed = (pulled ? 0 : megabytes * 4) + storage + 5000;
  const free = await freeMegabytes(folder);

  if (free < needed) throw new Error(`${task.id} needs ${needed} MB of free disk; ${free} MB are free`);
}

/** Checks that nothing else is being benchmarked here and the task fits, then makes sure its image is here. */
export async function prepareImage(task: Task, info: ImageInfo) {
  const reason = unusable(task, info);

  if (reason) throw new Error(`${task.id} can't run here: ${reason}`);

  if ((await sh(['docker', 'ps', '--quiet', '--filter', `label=${LABEL}`])).trim() !== '')
    throw new Error("Another task's container is running; one at a time");
  const image = task.environment.docker_image;
  const present = await isHere(image);
  await requireRoom(task, info, present);

  if (present) return;
  await appendFile(PULLED, `${image}\n`);
  await sh(['docker', 'pull', '--quiet', image]);
}

const ImageConfig = z.object({
  Env: z.array(z.string()).nullish(),
  User: z.string().nullish(),
  WorkingDir: z.string().startsWith('/'),
});

/**
 * A login shell, which the double starts for every command, forgets the image's variables, as does its environment. The
 * image's own programs come first on the path; ours only fill in what it lacks.
 */
function profile(env: readonly string[], path: string) {
  const exports = env.map((pair) => {
    const at = pair.indexOf('=');

    return `export ${pair.slice(0, at)}=${quote(pair.slice(at + 1))}`;
  });

  return [...exports, 'export HOME=/root', `export PATH=${quote(`${path}:${TOOLS}/bin`)}`, ''].join('\n');
}

export type Box = {
  name: string;
  url: string;
  token: string;
  workspaceId: string;
  /** The task's folder as its image names it. */
  workdir: string;
  /** The same folder inside the double's own, the only place its file calls reach. */
  shared: string;
  /** The variables a command of ours needs to find what the task's image meant it to. */
  env: string[];
};

type Start = { task: Task; workspaceId: string; port: number; token: string; scratch: string };

/** Starts the task's container and waits until the double answers. */
export async function startBox({ task, workspaceId, port, token, scratch }: Start): Promise<Box> {
  await requireFirewall();
  const { docker_image: image, memory_mb: memory, cpus, env: taskEnv } = task.environment;
  const inspected = await sh(['docker', 'image', 'inspect', '--format', '{{json .Config}}', image]);
  const config = ImageConfig.parse(JSON.parse(inspected));

  if (config.User && !['root', '0'].includes(config.User)) throw new Error(`${image} doesn't run as root`);
  const own = [...(config.Env ?? []), ...Object.entries(taskEnv).map(([name, value]) => `${name}=${value}`)];
  const path = own.findLast((pair) => pair.startsWith('PATH='))?.slice(5) ?? '/usr/local/bin:/usr/bin:/bin';
  const name = `cloud-swe-eval-${workspaceId}`;
  const workdir = config.WorkingDir;
  const shared = `/workspace/${workspaceId}/${basename(workdir)}`;

  // The double's file calls refuse a path outside its folder, and it resolves links. So the task's folder is a volume,
  // which Docker fills from the image, mounted at both places. Nothing can be renamed from it to another folder, which the
  // tests of `path-tracing-reverse` do: that task always scores 0 here.
  await sh(['docker', 'volume', 'create', '--label', LABEL, name]);
  await sh(
    [
      ['docker', 'create', '--name', name, '--label', LABEL, '--init', '--entrypoint', 'sh'],
      ['--memory', `${memory}m`, '--memory-swap', `${memory}m`, '--cpus', String(cpus), '--pids-limit', '2048'],
      ['--cap-drop', 'NET_RAW', '--network', NETWORK, ...DNS, '--publish', `127.0.0.1:${port}:9000`],
      ['--volume', `${name}:${workdir}`, '--volume', `${name}:${shared}`],
      ['--env', 'DOCKER_SANDBOX_TOKEN', image],
      // Our tools first for the double itself, whose certificates need our openssl. Commands get the profile's path.
      ['-c', `PATH=${TOOLS}/bin:$PATH exec node ${TOOLS}/sandbox.mjs`],
    ].flat(),
    { env: { DOCKER_SANDBOX_TOKEN: token } },
  );

  const tools = Bun.spawn(
    [
      ['docker', 'run', '--rm', '--label', LABEL, '--network', 'none', '--entrypoint', 'tar', TOOLS_IMAGE],
      ['-C', '/', '-c', TOOLS.slice(1)],
    ].flat(),
    { stdout: 'pipe' },
  );

  await sh(['docker', 'cp', '-', `${name}:/`], { stdin: tools.stdout });
  await Bun.write(
    join(scratch, 'profile.sh'),
    profile(
      own.filter((pair) => !pair.startsWith('PATH=')),
      path,
    ),
  );
  await sh(['docker', 'cp', join(scratch, 'profile.sh'), `${name}:/etc/profile.d/zz-cloud-swe-eval.sh`]);
  await sh(['docker', 'cp', DOUBLE, `${name}:${TOOLS}/sandbox.mjs`]);
  await sh(['docker', 'start', name]);
  await watchDisk(name);

  const env = [...own.filter((pair) => !pair.startsWith('PATH=')), `PATH=${path}`];
  const box = { name, url: `http://127.0.0.1:${port}`, token, workspaceId, workdir, shared, env };
  await waitUntilHealthy(box);
  // As the server's commands find them.
  await sh(['docker', 'exec', name, 'bash', '-lc', 'command -v cswe-exec && git --version && rg -V']);

  return box;
}

/** One request to the double itself, as the server's client makes them. */
export const askDouble = (box: Box, method: 'GET' | 'PUT' | 'POST', path: string, body?: object) =>
  fetch(new URL(path, box.url), {
    method,
    headers: { Authorization: `Bearer ${box.token}`, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });

async function waitUntilHealthy(box: Box) {
  for (let tries = 0; tries < 60; tries++) {
    const healthy = await askDouble(box, 'GET', '/health').then(
      (response) => response.ok,
      () => false,
    );

    if (healthy) return;
    await Bun.sleep(500);
  }

  const { stdout, stderr } = await attempt(['docker', 'logs', '--tail', '20', box.name]);
  throw new Error(`The sandbox double didn't start: ${stdout}${stderr}`);
}

/**
 * Runs the task's own tests, which the container has not held until now, and returns the reward they wrote. It is null when
 * the tests themselves could not run.
 */
export async function score(box: Box, task: Task, log: string): Promise<{ reward: number | null; timedOut: boolean }> {
  const state = await sh(['docker', 'inspect', '--format', '{{.State.Running}}', box.name]);

  if (state.trim() !== 'true') {
    // It ran until the agent did something to it, such as killing every `node`, or it filled the disk.
    await Bun.write(log, 'The container had ended before the tests\n');

    return { reward: 0, timedOut: false };
  }

  // The server lets a finished chat's sandbox pause after some minutes, which would freeze a service under test.
  await askDouble(box, 'POST', `/workspaces/${box.workspaceId}/resume`, { ttlSeconds: 86_400 });
  await sh(['docker', 'exec', box.name, 'sh', '-c', 'rm -rf /tests /logs/verifier && mkdir -p /logs/verifier']);
  await sh(['docker', 'cp', join(task.folder, 'tests'), `${box.name}:/tests`]);
  const { timeout_sec: seconds, env } = task.verifier;
  const variables = [...box.env, ...Object.entries(env).map(([name, value]) => `${name}=${value}`)];

  const tests = await attempt(
    [
      ['docker', 'exec', '--workdir', box.workdir, ...variables.flatMap((pair) => ['--env', pair])],
      [box.name, 'bash', '/tests/test.sh'],
    ].flat(),
    { timeoutMs: seconds * 1000 },
  );

  await Bun.write(log, tests.stdout + tests.stderr);

  if (tests.timedOut) return { reward: 0, timedOut: true };
  const written = (await sh(['docker', 'exec', box.name, 'cat', '/logs/verifier/reward.txt'])).trim();
  const reward = Number(written);

  if (written === '' || !Number.isFinite(reward)) throw new Error(`${task.id}'s tests wrote no reward; see ${log}`);

  // Every test script downloads pytest first, writes 0 also when that fails, and has it write this file.
  const ran = await attempt(['docker', 'exec', box.name, 'test', '-s', '/logs/verifier/ctrf.json']);

  return { reward: reward === 0 && ran.code !== 0 ? null : reward, timedOut: false };
}

const ofLabel = async (kind: 'container' | 'volume' | 'network' | 'image') => {
  const all = kind === 'container' ? ['--all'] : [];
  const listed = await attempt(['docker', kind, 'ls', ...all, '--quiet', '--filter', `label=${LABEL}`], {}, true);

  return [...new Set(lines(listed.stdout))];
};

/** Removes the containers that runs made, with their volumes. */
export async function removeBoxes() {
  for (const watch of watches) clearInterval(watch);
  watches.clear();
  const remove = { container: ['rm', '--force', '--volumes'], volume: ['rm', '--force'] };

  for (const kind of ['container', 'volume'] as const) {
    const found = await ofLabel(kind);

    if (found.length > 0) await attempt(['docker', kind, ...remove[kind], ...found], {}, true);
  }
}

/** Removes everything that runs made: safe to repeat, and to call after a run that was cut off anywhere. */
export async function removeAll({ images }: { images: boolean }) {
  await removeBoxes();

  for (const network of await ofLabel('network')) await attempt(['docker', 'network', 'rm', network], {}, true);
  await removeFirewall();

  if (!images) return;

  const pulled = await pulledImages();
  for (const image of [...pulled, ...(await ofLabel('image'))])
    await attempt(['docker', 'image', 'rm', image], {}, true);
  // One that is still in use stays on the list.
  const present = await Promise.all(pulled.map(async (image) => ((await isHere(image)) ? [`${image}\n`] : [])));
  if (present.flat().length > 0) await Bun.write(PULLED, present.flat().join(''));
  else await rm(PULLED, { force: true });
}

/** What benchmarks have left on this machine. */
export async function leftovers(): Promise<string[]> {
  const kinds = ['container', 'volume', 'network', 'image'] as const;
  const found = await Promise.all(kinds.map(async (kind) => ({ kind, ids: await ofLabel(kind) })));

  return [
    ...found.flatMap(({ kind, ids }) => ids.map((id) => `${kind} ${id}`)),
    ...(await pulledImages()).map((image) => `image ${image}`),
  ];
}
