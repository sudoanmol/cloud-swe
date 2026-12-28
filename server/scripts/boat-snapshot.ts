// Saves the snapshot that sandboxes at Boat start from, under the name in BOAT_SNAPSHOT: Boat's own image with what
// tunnels/image/boat.sh adds. It takes one start and some minutes. deploy/install.sh runs it when a part of it has
// changed. Usage: bun scripts/boat-snapshot.ts <sandbox-exec> <tunnels-guest>

import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { z } from 'zod';

import { ask, boatApi, One, pathOf, save, START } from '../src/sandboxes/boat.ts';
import { erase, labelled, untilReady, WORKSPACE_LABEL } from '../src/sandboxes/cloud.ts';
import { isShortage, WorkspaceError } from '../src/sandboxes/errors.ts';
import { readIdentity } from '../src/sandboxes/tunnels.ts';

const env = z
  .object({
    BOAT_API_KEY: z.string(),
    BOAT_SNAPSHOT: z.string().default('cloud-swe'),
    TUNNELS_SOCKET: z.string().default('/run/cloud-swe-tunnels/api.sock'),
  })
  // A line left blank counts as none, as in the server's own settings.
  .parse(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value)));

const settings = { ...env, DOCKER_SANDBOX_URL: undefined, DOCKER_SANDBOX_TOKEN: undefined };

// Boat says that a save can take minutes. Ours took less than one.
const SAVE_MS = 10 * 60_000;
const Ran = z.object({ exitCode: z.number().nullable(), stdout: z.string(), stderr: z.string() });
const execBin = process.argv[2];
const guestBin = process.argv[3];

if (!execBin || !guestBin) throw new Error('Usage: bun scripts/boat-snapshot.ts <sandbox-exec> <tunnels-guest>');
const image = join(import.meta.dirname, '../../tunnels/image');
const limit = AbortSignal.timeout(30 * 60_000);
const { certificate } = await readIdentity(env, limit);

const bytesOf = (...path: string[]) => Bun.file(join(...path)).bytes();

const files = new Bun.Archive(
  {
    'boat.sh': await bytesOf(image, 'boat.sh'),
    'sandbox.sh': await bytesOf(image, 'files/sandbox.sh'),
    runc: await bytesOf(image, 'files/runc'),
    'sandbox-exec': await bytesOf(execBin),
    'tunnels-guest': await bytesOf(guestBin),
    'ca.crt': certificate,
  },
  { compress: 'gzip' },
);

// How a run finds the machine of one that was cut off, after which install.sh always runs this again.
const LABEL = 'cloud-swe-snapshot';

const wanted = {
  name: `${env.BOAT_SNAPSHOT}-build`,
  type: 'default',
  ttlSeconds: 1800,
  labels: { [LABEL]: env.BOAT_SNAPSHOT },
  network: { inbound: 'boat-only', inboundAllow: [] },
  ...START,
  monitoring: false,
};

/** Makes the machine, as soon as Boat has one. Asked again with the same key, Boat makes no second one. */
async function make() {
  const once = { 'Idempotency-Key': crypto.randomUUID() };

  for (;;) {
    try {
      return One.parse(await ask(env, 'POST', '/sandboxes', limit, wanted, once)).sandbox.id;
    } catch (error) {
      const isAnswer = error instanceof WorkspaceError && !isShortage(error.reason) && error.reason !== 'unavailable';

      if (isAnswer || error instanceof z.ZodError) throw error;
      limit.throwIfAborted();
      console.log('Boat has no machine now, or did not answer. Asking again in 20 seconds.');
      await setTimeout(20_000, undefined, { signal: limit });
    }
  }
}

for (const { id, labels } of await labelled(boatApi, settings, LABEL, env.BOAT_SNAPSHOT, limit)) {
  // Never a chat's, should Boat give the label to what is made from the snapshot.
  if (!labels[WORKSPACE_LABEL]) await erase(boatApi, settings, id, limit);
}

const id = await make();

try {
  console.log(`Setting up ${id}.`);
  const state = await untilReady(boatApi, settings, id, limit);

  if (state !== 'running') throw new Error(`${id} is ${state}`);

  const ran = await ask(env, 'POST', `${pathOf(id)}/commands`, limit, {
    user: 'root',
    command:
      'set -o pipefail; mkdir /root/cswe && cd /root/cswe && base64 -d | tar -xz && bash boat.sh 2>&1 | tail -c 4000 && test -s /usr/local/bin/sandbox-exec && test -s /usr/local/bin/tunnels-guest',
    stdin: Buffer.from(await files.bytes()).toString('base64'),
    timeoutSeconds: 280,
  });

  const { exitCode, stdout, stderr } = Ran.parse(ran);

  if (exitCode !== 0) throw new Error(`boat.sh ended with ${exitCode}:\n${stdout}${stderr}`);
  // After a save that failed, the name may stand for the last good one again, and never for this one.
  await save(env, id, env.BOAT_SNAPSHOT, AbortSignal.any([limit, AbortSignal.timeout(SAVE_MS)]));
  console.log(`Saved ${env.BOAT_SNAPSHOT}.`);
} finally {
  await erase(boatApi, settings, id, AbortSignal.timeout(30_000));
}
