import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { WorkspaceId } from '@cloud-swe/protocol';

import { bringHome } from '../../src/sandboxes/boat-copy.ts';
import { openSandbox } from '../../src/sandboxes/index.ts';
import { sandboxFetch, sandboxLedger, sandboxRun } from '../support/sandbox-reader.ts';
import { DOCKER } from '../support/server.ts';

const env = { WORKSPACE_BACKEND: 'docker', ...DOCKER } as const;

async function shell(workspaceId: string, script: string) {
  const { code, output } = await sandboxRun(workspaceId, `set -e\n${script}`);
  assert.equal(code, 0, output);

  return output.trim();
}

/** A sandbox with the files that `make` makes, and its fork with the same ones. */
async function forked(sandboxes: ReturnType<typeof sandboxLedger>, make: string) {
  const [from, to] = [WorkspaceId.parse(crypto.randomUUID()), WorkspaceId.parse(crypto.randomUUID())];

  for (const id of [from, to]) {
    sandboxes.add(id);
    await sandboxFetch(id, '', { method: 'PUT', body: '{}' });
  }

  await shell(from, `(${make})\ncp -a . /var/tmp/save-${from}`);
  await shell(to, `cp -a /var/tmp/save-${from}/. . && rm -r /var/tmp/save-${from}`);
  const open = (id: typeof from) => openSandbox(env, { id, provider: 'docker', sandboxId: id });

  return {
    from,
    to,
    /** Brings the fork up to date, as if the save that it came from had been complete at `saved`. */
    update: (saved: number, restored = 0) =>
      bringHome(open(from), open(to), { id: to, saved, restored }, AbortSignal.timeout(20_000)),
  };
}

test('what comes along to a fork goes by when it changed before the save, and what looks the same only if it is new', async () => {
  await using sandboxes = sandboxLedger();

  const update = async ([secondsLater, isRestored]: readonly [number, boolean?]) => {
    const {
      from,
      to,
      update: bring,
    } = await forked(
      sandboxes,
      'mkdir d .ssh && cd d && echo old > edited && echo old > alike && touch -d 2020-01-01 alike && echo old > gone',
    );

    await shell(
      from,
      `echo 'echo hello' > .bash_profile; echo mine > .ssh/key; echo theirs > .ssh/authorized_keys; echo x > .asciinemarc
      cd d && echo newer > edited && echo new > alike && touch -d 2020-01-01 alike && rm gone && echo new > added`,
    );
    await bring(Date.now() + secondsLater * 1000, isRestored ? Date.now() + 1000 : 0);
    assert.equal(await shell(to, 'cat .ssh/key .asciinemarc; ls .ssh'), 'mine\nx\nkey');

    return shell(to, 'cd d && cat edited alike added && ls gone 2>/dev/null || true');
  };

  // Of what Boat put back only a moment ago, nothing that looks the same is new.
  assert.deepEqual(await Promise.all(([[170], [0, true], [181], [3590], [3601]] as const).map(update)), [
    'newer\nnew\nnew',
    'newer\nold\nnew',
    'newer\nold\nnew',
    'newer\nold\nnew',
    'old\nold\nnew\ngone',
  ]);
});

test('a folder that was put in the place of another comes along whole, and nothing of the other stays', async () => {
  await using sandboxes = sandboxLedger();

  const update = async (secondsLater: number) => {
    const {
      from,
      to,
      update: bring,
    } = await forked(
      sandboxes,
      `mkdir -p v/foo new src/lib src.bak/lib && echo 1.0.1 > v/foo/version && echo 1.0.2 > new/version
      echo x > src/lib/only-now && echo x > src.bak/lib/kept && touch -d 2020-01-01 v/foo/version new/version`,
    );

    const made = Date.now();
    await setTimeout(1000);
    await shell(from, 'rm -r v/foo src && mv new v/foo && mv src.bak src');
    await bring(made + 500 + secondsLater * 1000);

    return shell(to, 'cat v/foo/version; ! ls new src.bak 2>/dev/null; ls src/lib');
  };

  // At first the times of what is in the folders are from before the save, and then from an hour before it.
  const [fresh, late] = await Promise.all([update(180), update(3600)]);
  assert.equal(fresh, '1.0.2\nkept');
  assert.match(late, /\nkept$/);
});
