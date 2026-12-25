// Boat makes a second sandbox from the last save of the first, which is a minute old or more. This brings the home folder
// up to date: the new one says what it has, the first one packs what differs, and the new one unpacks it.

import { logCallFailed } from '../lib/errors.ts';
import { WorkspaceError } from './errors.ts';
import { MAX_TRANSFER_BYTES, type SandboxApi } from './provider.ts';

const STEP_MS = 60_000;

/**
 * Goes through the home folder. What Boat puts there on every machine anew stays out, some 100 MB. Names are bytes, and
 * two are kept apart by a zero byte, so any will do. What comes with a path is when it changed, how it looks, and when it
 * or a folder that it is in changed: a folder that is moved takes along files that didn't.
 */
const WALK = String.raw`
import os, sys
OWN = b'.ssh .system-config .dbus .Xauthority .config/ibus .cache/ibus .cache/tracker3 .nvm/.cache .pi/agent/npm'.split()
DISK = os.stat('.').st_dev

def walk():
    folders = [(b'', 0)]
    while folders:
        folder, around = folders.pop()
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
            if found.st_dev != DISK or path in OWN or path.startswith((b'.ascii', b'.xsession')):
                continue
            moved = max(around, found.st_ctime)
            is_folder = entry.is_dir(follow_symlinks=False)
            if is_folder:
                folders.append((path, moved))
            size = (0, 0) if is_folder else (found.st_size, found.st_mtime_ns)
            looks = b'%o %d %d %d %d' % (found.st_mode, found.st_uid, found.st_gid, *size)
            yield path, found.st_ctime, looks, moved
`;

const LIST = String.raw`${WALK}
for path, _, looks, _ in walk():
    sys.stdout.buffer.write(path + b'\0' + looks + b'\0')
`;

/**
 * Writes what the fork must lose and what it must get. Boat keeps no change times in a save, and has files of its own that
 * differ from machine to machine. So a file is taken when the fork has none, when it changed since three minutes before
 * the save was complete, or when it looks different and changed within the hour before that, should the save have taken so
 * long. The folders of all these go along, for their times.
 */
const COMPARE = String.raw`${WALK}
at, saved = sys.argv[1], float(sys.argv[2])
fields = open(at + '/had', 'rb').read().split(b'\0')
had = dict(zip(fields[::2], fields[1::2]))
now, new, gone = {b'': (os.stat('.').st_ctime, b'')}, set(), []

for path, changed, looks, moved in walk():
    now[path] = changed, looks
    if changed > saved - 180 or path not in had or (moved > saved - 3600 and had[path] != looks):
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

async function run(sandbox: SandboxApi, step: string, at: string, lines: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const { exitCode, stdout } = await sandbox.exec(['set -euo pipefail', `at=${at}`, ...lines].join('\n'), STEP_MS);

  if (exitCode !== 0) {
    logCallFailed('boat', { call: `/copy/${step}`, exitCode });
    throw new WorkspaceError('unavailable');
  }

  return stdout.split('\n').filter(Boolean);
}

/** Brings files over, one after the other. None is larger than what a call can carry. */
async function carry(
  [from, there]: [SandboxApi, string],
  [to, here]: [SandboxApi, string],
  names: string[],
  signal: AbortSignal,
) {
  for (const name of names) {
    // A sandbox says these, so they are nothing to trust.
    if (!/^(had|gone|new)\.[a-z]+$/.test(name)) throw new WorkspaceError('invalid_response');
    const bytes = await from.readBytes(`${there}/${name}`, signal, MAX_TRANSFER_BYTES);
    await to.write(`${here}/${name}`, bytes, signal, MAX_TRANSFER_BYTES);
  }
}

/**
 * Makes the home folder of `to`, a fork of `from`, the same as that of `from` is now. `saved` is when the save was
 * complete that the fork is made from, or one before it. `id` is for the names of the files that this needs on both.
 */
export async function bringHome(
  from: SandboxApi,
  to: SandboxApi,
  { id, saved }: { id: string; saved: number },
  signal: AbortSignal,
) {
  const [there, here] = [`/var/tmp/cswe-copy-${id}-from`, `/var/tmp/cswe-copy-${id}-to`];
  const pieces = (name: string) =>
    `zstd -q -T0 | (cd $at && split -b ${MAX_TRANSFER_BYTES} - ${name}. && ls ${name}.*)`;

  try {
    const [had] = await Promise.all([
      run(to, 'list', here, ['rm -rf $at && mkdir $at', `{ ${python(LIST)}\n} | ${pieces('had')}`], signal),
      run(from, 'prepare', there, ['rm -rf $at && mkdir $at'], signal),
    ]);

    await carry([to, here], [from, there], had, signal);

    const packed = await run(
      from,
      'pack',
      there,
      [
        'cat $at/had.* | zstd -dq > $at/had',
        python(COMPARE, '$at', String(saved / 1000)),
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
