// What a copy of a sandbox must not bring along. A provider starts one with all files of its parent, so also with the
// records of its commands and with its containers. None of those may run in the copy, as they would do the parent's work
// a second time, on the copied volumes.

import { oneAtATime } from '../lib/concurrency.ts';
import { quote } from '../lib/text.ts';
import { WorkspaceError } from './errors.ts';
import type { SandboxApi } from './provider.ts';

/** While this file is there, the wrapper of runc starts no container (tunnels/image/files/runc). */
const NO_CONTAINERS = '/run/cswe-no-containers';

// InstaBox's part: a copy has its parent's containers from the start, and Docker starts them as it boots, before anybody
// could reach it. So the parent holds a note while it is copied, and the image has a service that looks for one before
// Docker starts (tunnels/image/instabox.sh).

const NOTE = '/var/lib/cswe/copying';

// Concurrent forks of one parent share the note: it is written on the first and removed once the last finishes.
const activeNotes = new Map<string, number>();
const noteTurn = oneAtATime();

/** Leaves the note that whatever boots from these files soon is a copy. The answer takes it away again. */
export async function announceCopy(parentId: string, parent: SandboxApi) {
  await noteTurn(parentId, async () => {
    const count = activeNotes.get(parentId) ?? 0;
    if (count === 0) await run(parent, 20, `sudo touch ${NOTE}`);
    activeNotes.set(parentId, count + 1);
  });

  let released = false;

  return () => {
    if (released) return Promise.resolve();
    released = true;

    return noteTurn(parentId, async () => {
      const next = (activeNotes.get(parentId) ?? 1) - 1;
      if (next <= 0) {
        activeNotes.delete(parentId);
        await run(parent, 20, `sudo rm -f ${NOTE}`);
      } else {
        activeNotes.set(parentId, next);
      }
    });
  };
}

/** Removes the parent's traces and every container from a copy, and lets others start from then on. Fails when one ran. */
export const cleanKeptContainers = (copy: SandboxApi, records: string) =>
  run(
    copy,
    CONTAINERS_SECONDS + 20,
    `sudo touch ${NO_CONTAINERS}
    sudo find ${records} -mindepth 1 -delete
    sudo rm -f .cloud-swe/env.json* ${NOTE}
    until docker info >/dev/null 2>&1; do [ $SECONDS -lt ${CONTAINERS_SECONDS} ]; sleep 0.2; done
    kept=$(docker ps -aq)
    [ -z "$kept" ] || docker rm -f $kept >/dev/null
    started=$(${pastEvents('start', '0')})
    [ -z "$started" ]
    sudo rm -f ${NO_CONTAINERS}`,
  );

// Boat's part: it makes a copy's containers anew some seconds after the copy is ready, starts each at once, and doesn't say
// when it is done.

/** How long the containers of a sandbox that is ready may take to come back. Seen at Boat: 6 to 11 seconds. */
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

/**
 * Removes the parent's command records and variables, waits until Boat has made each of these containers in a copy,
 * removes them, and lets others start from then on. Images and volumes stay. Fails when one never comes, or one has
 * run: then nobody can say what the copy is like.
 */
export const cleanRemadeContainers = (copy: SandboxApi, records: string, names: Set<string>) =>
  run(
    copy,
    CONTAINERS_SECONDS + 20,
    names.size === 0
      ? `sudo find ${records} -mindepth 1 -delete
    sudo rm -f .cloud-swe/env.json* ${NO_CONTAINERS}`
      : `sudo touch ${NO_CONTAINERS}
    sudo find ${records} -mindepth 1 -delete
    sudo rm -f .cloud-swe/env.json*
    end=$((SECONDS + ${CONTAINERS_SECONDS}))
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
