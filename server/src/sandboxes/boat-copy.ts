// Boat starts a copy of a sandbox like one that wakes: with its files, and then with its containers. None of the parent's
// may run in the copy, as they would do its work a second time, on the copied volumes. Boat makes them anew some seconds
// after the sandbox is ready, starts each at once, and doesn't say when it is done.

import { quote } from '../lib/text.ts';
import { WorkspaceError } from './errors.ts';
import type { ProviderKeys, ProviderPolicy, SandboxApi } from './provider.ts';

/** Where commands are recorded: Boat gives a sandbox a new machine when it wakes, with its files but without /tmp. */
export const BOAT_RECORDS = '/var/lib/cswe/commands';

export const boatIdleSeconds = ({ BOAT_IDLE_MINUTES }: Pick<ProviderKeys, 'BOAT_IDLE_MINUTES'>) =>
  Math.round((BOAT_IDLE_MINUTES ?? 15) * 60);

export const BOAT_POLICY: ProviderPolicy = {
  recordsDir: BOAT_RECORDS,
  timeouts: { copy: '10 minutes', resume: '10 minutes' },
  keepDays: 14,
  idleSeconds: boatIdleSeconds,
  activeFloorIdle: true,
  copyDropsEphemeral: true,
  room: (env) => ({ waitMs: env.BOAT_WAIT_MS, silentMs: env.BOAT_SILENT_MS, pauses: true, restMs: env.BOAT_REST_MS }),
};

/** While this file is there, the wrapper of runc starts no container (tunnels/image/files/runc). */
const NO_CONTAINERS = '/run/cswe-no-containers';

/** How long Boat may take to bring back the containers of a sandbox that is ready. Seen: 6 to 11 seconds. */
const CONTAINERS_SECONDS = 60;

/** Lists what happened to containers from Docker's own memory. Networks and volumes have events of the same names. */
const pastEvents = (event: string, since: string) =>
  `docker events --filter type=container --filter event=${event} --since ${since} --until "$(date +%s.%N)"`;

async function run(sandbox: SandboxApi, seconds: number, script: string) {
  const { exitCode, stdout } = await sandbox.exec(`set -euo pipefail\n${script}`, seconds * 1000);

  if (exitCode !== 0) throw new WorkspaceError('unavailable');

  return stdout;
}

/**
 * The names of a sandbox's containers, also of those that don't run, and the time by its own clock (`at`). With the `at`
 * of an earlier look, also of each that was made since and may be gone again. Docker answers only some seconds after a
 * sandbox woke.
 */
export async function containersOf(sandbox: SandboxApi, since?: string) {
  const said = await run(
    sandbox,
    20,
    `echo "at=$(date +%s.%N)"
    command -v docker >/dev/null || exit 0
    until docker info >/dev/null 2>&1; do [ $SECONDS -lt 15 ]; sleep 0.2; done
    docker ps -a --format 'name={{.Names}}'
    ${since === undefined ? '' : `${pastEvents('create', quote(since))} --format 'name={{.Actor.Attributes.name}}'`}`,
  );

  // A login shell's profile may print something too.
  const all = (key: string) =>
    said.split('\n').flatMap((line) => (line.startsWith(`${key}=`) ? [line.slice(key.length + 1)] : []));

  const [at] = all('at');

  if (!at) throw new WorkspaceError('invalid_response');

  return { names: all('name'), at };
}

/** Keeps the containers of a new copy from starting, and removes the variables and `records` of its parent's commands. */
export const removeTraces = (copy: SandboxApi, records: string) =>
  run(
    copy,
    20,
    `sudo touch ${NO_CONTAINERS}
    sudo find ${records} -mindepth 1 -delete
    sudo rm -f .cloud-swe/env.json*`,
  );

/**
 * Waits until Boat has made each of these containers in a copy, removes them, and lets others start from then on. Images
 * and volumes stay. Fails when one never comes, or one has run: then nobody can say what the copy is like.
 */
export const removeContainers = (copy: SandboxApi, names: Set<string>) =>
  run(
    copy,
    CONTAINERS_SECONDS + 20,
    names.size === 0
      ? `sudo rm -f ${NO_CONTAINERS}`
      : `end=$((SECONDS + ${CONTAINERS_SECONDS}))
    # From Docker's own list of what happened: one made with --rm is gone as soon as it could not be started.
    made() { ${pastEvents('create', '0')} --format '{{.Actor.Attributes.name}}' 2>/dev/null || true; }
    for name in ${[...names].map(quote).join(' ')}; do
      until made | grep -qxF -- "$name"; do [ $SECONDS -lt $end ]; sleep 0.2; done
    done
    while :; do
      ids=$(docker ps -aq)
      [ -n "$ids" ] || break
      [ $SECONDS -lt $end ]
      docker rm -f $ids >/dev/null 2>&1 || sleep 0.2
    done
    started=$(${pastEvents('start', '0')})
    [ -z "$started" ]
    sudo rm -f ${NO_CONTAINERS}`,
  );
