// Boat makes a second sandbox from the last save of the first, which is a minute old or more. This brings the home folder
// up to date: the new one says what it has, the first one packs what differs, and the new one unpacks it.

import { logCallFailed } from '../lib/errors.ts';
import { WorkspaceError } from './errors.ts';
import type { SandboxApi } from './provider.ts';

const STEP_MS = 60_000;

/** Each copy that is under way holds one piece in memory, and a chat may ask for many at once. */
const PIECE_BYTES = 8_388_608;

/**
 * Goes through the home folder. What Boat puts there on every machine anew stays out, some 100 MB. Names are bytes, and
 * two are kept apart by a zero byte, so any will do. What comes with a path is how it looks and three times: when it
 * changed, when it or a folder that it is in changed, and when a folder that it is in was put where it is. A folder that
 * is moved takes along files that didn't change, and of itself only the change time is new.
 */
const WALK = String.raw`
import os, sys
OWN = b'.ssh/authorized_keys .ascii .system-config .dbus .Xauthority .config/ibus .cache/ibus .cache/tracker3 .nvm/.cache .pi/agent/npm'.split()
DISK = os.stat('.').st_dev

def walk():
    folders = [(b'', 0, 0)]
    while folders:
        folder, around, placed = folders.pop()
        try:
            entries = list(os.scandir(folder or b'.'))
        except (FileNotFoundError, NotADirectoryError):
            continue
        for entry in entries:
            path = os.path.join(folder, entry.name)
            try:
                found = entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            if found.st_dev != DISK or path in OWN or path.startswith((b'.ascii-', b'.xsession-errors')):
                continue
            moved = max(around, found.st_ctime)
            is_folder = entry.is_dir(follow_symlinks=False)
            if is_folder:
                is_placed = found.st_ctime_ns > found.st_mtime_ns
                folders.append((path, moved, max(placed, found.st_ctime) if is_placed else placed))
            size = (0, 0) if is_folder else (found.st_size, found.st_mtime_ns)
            looks = b'%o %d %d %d %d' % (found.st_mode, found.st_uid, found.st_gid, *size)
            yield path, looks, found.st_ctime, moved, placed
`;

const LIST = String.raw`${WALK}
for path, looks, *_ in walk():
    sys.stdout.buffer.write(path + b'\0' + looks + b'\0')
`;

/**
 * Writes what the fork must lose and what it must get. Boat keeps no change times in a save, and has files of its own that
 * differ from machine to machine. So a file is taken when the fork has none, when it changed since three minutes before
 * the save was complete, or when it looks different and changed within the hour before that, should the save have taken so
 * long. What Boat put back itself when the sandbox last woke looks new and isn't, so it only counts when it looks
 * different. The folders of all these go along, for their times. So does all that is in a folder that was moved since, as what
 * it took the place of may look the same.
 */
const COMPARE = String.raw`${WALK}
at, saved, restored = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
fields = open(at + '/had', 'rb').read().split(b'\0')
had = dict(zip(fields[::2], fields[1::2]))
now, new, gone = {b'': (os.stat('.').st_ctime, b'')}, set(), []

for path, looks, changed, moved, placed in walk():
    now[path] = moved, looks
    if max(changed, placed) > max(saved - 180, restored) or path not in had or (moved > saved - 3600 and had[path] != looks):
        new.add(path)

kind = lambda looks: int(looks.split()[0], 8) >> 12
for path, looks in had.items():
    if path in now:
        # Another kind of file must make room first.
        is_gone = path in new and kind(now[path][1]) != kind(looks)
    else:
        is_gone = now.get(os.path.dirname(path), (0,))[0] > saved - 3600
    if is_gone:
        gone.append(path)

new |= {os.path.dirname(path) for path in [*new, *gone]} & now.keys() - {b''}
for name, paths in ('new', sorted(new)), ('gone', gone):
    with open(at + '/' + name, 'wb') as file:
        file.write(b''.join(path + b'\0' for path in paths))
`;

const python = (program: string, ...args: string[]) => `sudo python3 -I - ${args.join(' ')} <<'PYTHON'${program}PYTHON`;

const PIECE = /^(had|gone|new)\.[a-z]+$/;

/** Runs a step, and returns the names of the pieces that it made. A login shell's profile may print something too. */
async function run(sandbox: SandboxApi, step: string, at: string, lines: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const { exitCode, stdout } = await sandbox.exec(['set -euo pipefail', `at=${at}`, ...lines].join('\n'), STEP_MS);

  if (exitCode !== 0) {
    logCallFailed('boat', { call: `/copy/${step}`, exitCode });
    throw new WorkspaceError('unavailable');
  }

  return stdout.split('\n').filter((line) => PIECE.test(line));
}

/** Brings files over, one after the other. None is larger than what a call can carry. */
async function carry(
  [from, there]: [SandboxApi, string],
  [to, here]: [SandboxApi, string],
  names: string[],
  signal: AbortSignal,
) {
  for (const name of names) {
    const bytes = await from.readBytes(`${there}/${name}`, signal, PIECE_BYTES);
    await to.write(`${here}/${name}`, bytes, signal, PIECE_BYTES);
  }
}

/**
 * Makes the home folder of `to`, a fork of `from`, the same as that of `from` is now. `saved` is when the save was
 * complete that the fork is made from, or one before it, and `restored` when `from` last had all its files back after it
 * was started, 0 if that isn't known. `id` is for the names of the files that this needs on both.
 */
export async function bringHome(
  from: SandboxApi,
  to: SandboxApi,
  { id, saved, restored }: { id: string; saved: number; restored: number },
  signal: AbortSignal,
) {
  const [there, here] = [`/var/tmp/cswe-copy-${id}-from`, `/var/tmp/cswe-copy-${id}-to`];

  const pieces = (name: string) => `zstd -q -T0 | (cd $at && split -b ${PIECE_BYTES} - ${name}. && ls ${name}.*)`;

  try {
    await run(from, 'prepare', there, ['rm -rf $at && mkdir $at'], signal);
    const had = await run(
      to,
      'list',
      here,
      ['rm -rf $at && mkdir $at', `{ ${python(LIST)}\n} | ${pieces('had')}`],
      signal,
    );
    await carry([to, here], [from, there], had, signal);

    const packed = await run(
      from,
      'pack',
      there,
      [
        'cat $at/had.* | zstd -dq > $at/had',
        python(COMPARE, '$at', String(saved / 1000), String(restored / 1000)),
        // The format that keeps times exact, for the builds that go by them. 1 says that a file changed while it was read,
        // as one may that a program writes to.
        `{ sudo tar -c --format=posix --null --no-recursion --ignore-failed-read -T $at/new || [ $? = 1 ]; } | ${pieces('new')}`,
        `cat $at/gone | ${pieces('gone')}`,
      ],
      signal,
    );

    await carry([from, there], [to, here], packed, signal);

    await run(
      to,
      'unpack',
      here,
      [
        'cat $at/gone.* | zstd -dq | sudo xargs -0r rm -rf --',
        'cat $at/new.* | zstd -dq | sudo tar -xp --numeric-owner',
        'rm -rf $at',
      ],
      signal,
    );
  } finally {
    // The new one goes with its files when this fails.
    await from.exec(`rm -rf ${there}`, STEP_MS).catch(() => undefined);
  }
}
