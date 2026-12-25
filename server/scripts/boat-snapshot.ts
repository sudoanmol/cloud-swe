// Saves the snapshot that sandboxes at Boat start from, under the name in BOAT_SNAPSHOT: Boat's own image with what
// sandbox-host/image/boat.sh adds. It takes one start and some minutes. deploy/install.sh runs it when a part of it has
// changed. Usage: bun scripts/boat-snapshot.ts <cswe-exec>

import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { z } from 'zod';

import { ask, erase, One, pathOf, readIdentity, START, untilReady } from '../src/sandboxes/boat.ts';
import { isShortage, WorkspaceError } from '../src/sandboxes/errors.ts';

const env = z
  .object({
    BOAT_API_KEY: z.string(),
    BOAT_SNAPSHOT: z.string().default('cloud-swe'),
    TUNNELS_SOCKET: z.string().default('/run/cloud-swe-tunnels/api.sock'),
  })
  .parse(process.env);

const Ran = z.object({ exitCode: z.number().nullable(), stdout: z.string(), stderr: z.string() });
const Saved = z.object({ snapshot: z.object({ status: z.enum(['saving', 'ready', 'failed']) }) });

const program = process.argv[2];

if (!program) throw new Error('Usage: bun scripts/boat-snapshot.ts <cswe-exec>');
const image = join(import.meta.dirname, '../../sandbox-host/image');
const limit = AbortSignal.timeout(30 * 60_000);
const { certificate } = await readIdentity(env, limit);

const files = new Bun.Archive(
  {
    'boat.sh': Bun.file(join(image, 'boat.sh')),
    'sandbox.sh': Bun.file(join(image, 'files/sandbox.sh')),
    runc: Bun.file(join(import.meta.dirname, 'e2b-template/runc')),
    'cswe-exec': Bun.file(program),
    'ca.crt': certificate,
  },
  { compress: 'gzip' },
);

const wanted = {
  name: `${env.BOAT_SNAPSHOT}-build`,
  type: 'default',
  ttlSeconds: 1800,
  network: { inbound: 'boat-only', inboundAllow: [] },
  ...START,
  monitoring: false,
};

/** Makes the machine, as soon as Boat has one. */
async function make() {
  for (;;) {
    try {
      return One.parse(await ask(env, 'POST', '/sandboxes', limit, wanted)).sandbox.id;
    } catch (error) {
      if (!(error instanceof WorkspaceError) || !isShortage(error.reason)) throw error;
      console.log('Boat has no machine now. Asking again in 20 seconds.');
      await setTimeout(20_000, undefined, { signal: limit });
    }
  }
}

const id = await make();

try {
  console.log(`Setting up ${id}.`);
  const state = await untilReady(env, id, limit);

  if (state !== 'running') throw new Error(`${id} is ${state}`);

  const ran = await ask(env, 'POST', `${pathOf(id)}/commands`, limit, {
    user: 'root',
    command:
      'set -o pipefail; mkdir /root/cswe && cd /root/cswe && base64 -d | tar -xz && bash boat.sh 2>&1 | tail -c 4000',
    stdin: Buffer.from(await files.bytes()).toString('base64'),
    timeoutSeconds: 280,
  });

  const { exitCode, stdout, stderr } = Ran.parse(ran);

  if (exitCode !== 0) throw new Error(`boat.sh ended with ${exitCode}:\n${stdout}${stderr}`);
  await ask(env, 'POST', '/saved-snapshots', limit, { sandboxId: id, name: env.BOAT_SNAPSHOT });
  let status = 'saving';

  while (status === 'saving') {
    await setTimeout(2000, undefined, { signal: limit });
    status = Saved.parse(await ask(env, 'GET', `/saved-snapshots/${env.BOAT_SNAPSHOT}`, limit)).snapshot.status;
  }

  if (status !== 'ready') throw new Error(`Boat could not save ${env.BOAT_SNAPSHOT}`);
  console.log(`Saved ${env.BOAT_SNAPSHOT}.`);
} finally {
  await erase(env, id, AbortSignal.timeout(30_000));
}
