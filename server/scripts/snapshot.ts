// Saves the image that sandboxes at a provider start from: the provider's own with what its recipe in tunnels/image adds.
// It takes one start and some minutes. deploy/install.sh runs it when a part of it has changed. Usage:
// bun scripts/snapshot.ts <boat | instabox> <sandbox-exec> <tunnels-guest>

import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { z } from 'zod';

import * as boat from '../src/sandboxes/boat.ts';
import { type Cloud, erase, labelled, untilReady, WORKSPACE_LABEL } from '../src/sandboxes/cloud.ts';
import { isShortage, WorkspaceError } from '../src/sandboxes/errors.ts';
import * as instabox from '../src/sandboxes/instabox.ts';
import { readIdentity } from '../src/sandboxes/tunnels.ts';

const env = z
  .object({
    BOAT_API_KEY: z.string().optional(),
    BOAT_SNAPSHOT: z.string().default('cloud-swe'),
    INSTABOX_API_KEY: z.string().optional(),
    INSTABOX_SNAPSHOT: z.string().default('cloud-swe'),
    TUNNELS_SOCKET: z.string().default('/run/cloud-swe-tunnels/api.sock'),
  })
  // A line left blank counts as none, as in the server's own settings.
  .parse(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value)));

const settings = {
  ...env,
  BOAT_API_KEY: env.BOAT_API_KEY,
  INSTABOX_API_KEY: env.INSTABOX_API_KEY,
  DOCKER_SANDBOX_URL: undefined,
  DOCKER_SANDBOX_TOKEN: undefined,
};

/** The most that a build may take, after which a machine that was left behind may be deleted. */
const BUILD_SECONDS = 1800;
const RECIPE_SECONDS = 900;
const RECIPE_LOOK_MS = 5000;
/** The most that goes into one command, below what every provider takes. */
const PART_BYTES = 512 * 1024;
// A provider says that a save can take minutes. Ours took less than one at Boat.
const SAVE_MS = 10 * 60_000;
/** How a run finds the machine of one that was cut off, after which install.sh always runs this again. */
const LABEL = 'cloud-swe-snapshot';

type Ran = { exitCode: number | null; stdout: string; stderr: string };

/** What a provider does for this in its own way. */
type Builder = {
  cloud: Cloud;
  /** The name of what is saved. */
  name: string;
  /** Asks for a machine with the provider's own image. Asked again with the same key, it makes no second one. */
  make: (once: string) => Promise<string>;
  /** Runs a script as root, for less than a minute. */
  run: (id: string, command: string, stdin?: string) => Promise<Ran>;
  /** Resolves when new sandboxes start from what the machine is now. */
  save: (id: string, signal: AbortSignal) => Promise<void>;
};

const limit = AbortSignal.timeout(BUILD_SECONDS * 1000);
const BoatRan = z.object({ exitCode: z.number().nullable(), stdout: z.string(), stderr: z.string() });
const InstaBoxRan = z.object({ exitCode: z.number(), stdout: z.string(), stderr: z.string() });

const builders: Record<Cloud['name'], () => Builder> = {
  boat: () => ({
    cloud: boat.boatApi,
    name: env.BOAT_SNAPSHOT,
    async make(once) {
      const wanted = {
        name: `${env.BOAT_SNAPSHOT}-build`,
        type: 'default',
        ttlSeconds: BUILD_SECONDS,
        labels: { [LABEL]: env.BOAT_SNAPSHOT },
        network: { inbound: 'boat-only', inboundAllow: [] },
        ...boat.START,
        monitoring: false,
      };

      const answer = await boat.ask(settings, 'POST', '/sandboxes', limit, wanted, { 'Idempotency-Key': once });

      return boat.One.parse(answer).sandbox.id;
    },
    run: async (id, command, stdin) =>
      BoatRan.parse(
        await boat.ask(settings, 'POST', `${boat.pathOf(id)}/commands`, limit, {
          user: 'root',
          command,
          stdin,
          timeoutSeconds: 60,
        }),
      ),
    // After a save that failed, the name may stand for the last good one again, and never for this one.
    save: (id, signal) => boat.save(settings, id, env.BOAT_SNAPSHOT, signal),
  }),
  instabox: () => ({
    cloud: instabox.instaboxApi,
    name: env.INSTABOX_SNAPSHOT,
    make: (once) => instabox.makeBuilder(settings, { [LABEL]: env.INSTABOX_SNAPSHOT }, BUILD_SECONDS, once, limit),
    run: async (id, command, stdin) =>
      InstaBoxRan.parse(
        await instabox.ask(settings, 'POST', `${instabox.pathOf(id)}/exec`, limit, {
          body: { argv: ['sudo', 'bash', '-c', command], stdin, timeoutSeconds: 60 },
          once: crypto.randomUUID(),
        }),
      ),
    save: (id, signal) => instabox.save(settings, id, env.INSTABOX_SNAPSHOT, signal),
  }),
};

const [provider, execBin, guestBin] = process.argv.slice(2);
const isProvider = (name = ''): name is Cloud['name'] => name in builders;

if (!isProvider(provider) || !execBin || !guestBin)
  throw new Error('Usage: bun scripts/snapshot.ts <boat | instabox> <sandbox-exec> <tunnels-guest>');

const { cloud, name, make, run, save } = builders[provider]();
const image = join(import.meta.dirname, '../../tunnels/image');
const { certificate, sshKey } = await readIdentity(env, limit);
const bytesOf = (...path: string[]) => Bun.file(join(...path)).bytes();

const files = new Bun.Archive(
  {
    'recipe.sh': await bytesOf(image, `${provider}.sh`),
    'common.sh': await bytesOf(image, 'common.sh'),
    'zzz-sandbox.sh': await bytesOf(image, 'files/zzz-sandbox.sh'),
    runc: await bytesOf(image, 'files/runc'),
    'sandbox-exec': await bytesOf(execBin),
    'tunnels-guest': await bytesOf(guestBin),
    'ca.crt': certificate,
    'tunnels.pub': `${sshKey.trim()}\n`,
  },
  { compress: 'gzip' },
);

/** Makes the machine, as soon as the provider has one. */
async function untilMade() {
  const once = crypto.randomUUID();

  for (;;) {
    try {
      return await make(once);
    } catch (error) {
      const isAnswer = error instanceof WorkspaceError && !isShortage(error.reason) && error.reason !== 'unavailable';

      if (isAnswer || error instanceof z.ZodError) throw error;
      limit.throwIfAborted();
      const why = error instanceof WorkspaceError ? error.reason : 'no answer';
      console.log(`${provider} makes no machine now (${why}). Asking again in 20 seconds.`);
      await setTimeout(20_000, undefined, { signal: limit });
    }
  }
}

/** Runs one that must end well, and returns what it wrote. */
async function mustRun(id: string, command: string, stdin?: string) {
  const { exitCode, stdout, stderr } = await run(id, command, stdin);

  if (exitCode !== 0) throw new Error(`Ended with ${exitCode} in ${id}:\n${stdout}${stderr}`);

  return stdout;
}

for (const { id, labels } of await labelled(cloud, settings, LABEL, name, limit)) {
  // Never a chat's, should the provider give the label to what is made from the image.
  if (!labels[WORKSPACE_LABEL]) await erase(cloud, settings, id, limit);
}

const id = await untilMade();

try {
  console.log(`Setting up ${id}.`);
  const state = await untilReady(cloud, settings, id, limit);

  if (state !== 'running') throw new Error(`${id} is ${state}`);

  const upload = await files.bytes();

  for (let at = 0; at < upload.length; at += PART_BYTES) {
    const part = Buffer.from(upload.subarray(at, at + PART_BYTES)).toString('base64');
    await mustRun(id, 'base64 -d >>/root/cswe.tar.gz', part);
  }

  // No provider's request stays open for as long as the recipe may take, so it runs by itself.
  await mustRun(
    id,
    `mkdir /root/cswe && tar -xzf /root/cswe.tar.gz -C /root/cswe && rm /root/cswe.tar.gz
    systemd-run --quiet --unit=cswe-recipe --property=Type=oneshot --property=RemainAfterExit=yes --no-block \\
      --setenv=HOME=/root bash -c 'bash /root/cswe/recipe.sh >/root/cswe.log 2>&1; echo $? >/root/cswe.exit'`,
  );

  const since = Date.now();
  let exit = '';

  while (!exit) {
    if (Date.now() - since > RECIPE_SECONDS * 1000) throw new Error('The recipe took too long.');
    await setTimeout(RECIPE_LOOK_MS, undefined, { signal: limit });
    exit = (await mustRun(id, 'cat /root/cswe.exit 2>/dev/null || true')).trim();
  }

  if (exit !== '0')
    throw new Error(`${provider}.sh ended with ${exit}:\n${await mustRun(id, 'tail -c 4000 /root/cswe.log')}`);
  await mustRun(
    id,
    `test -s /usr/local/bin/sandbox-exec && test -s /usr/local/bin/tunnels-guest
    systemctl stop cswe-recipe; rm -f /root/cswe.log /root/cswe.exit; sync`,
  );
  await save(id, AbortSignal.any([limit, AbortSignal.timeout(SAVE_MS)]));
  console.log(`Saved ${name}.`);
} finally {
  await erase(cloud, settings, id, AbortSignal.timeout(30_000));
}
