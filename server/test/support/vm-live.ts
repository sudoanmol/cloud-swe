import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

/** Whether the tests run against a sandbox server (bun run test --vm), which must hold nobody's chats. */
export const live = process.env.WORKSPACE_BACKEND === 'vm';

export const env = {
  WORKSPACE_BACKEND: 'vm',
  SANDBOX_HOST_URL: process.env.SANDBOX_HOST_URL ?? '',
  SANDBOX_HOST_TOKEN: process.env.SANDBOX_HOST_TOKEN ?? '',
  SANDBOX_HOST_DISK_KEY: process.env.SANDBOX_HOST_DISK_KEY ?? '',
} as const;

/** One call to the sandbox server, past the client under test. */
export async function host<Answer>(method: string, path: string, body?: object): Promise<Answer> {
  const response = await fetch(new URL(`/v1${path}`, env.SANDBOX_HOST_URL), {
    method,
    headers: { Authorization: `Bearer ${env.SANDBOX_HOST_TOKEN}`, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
    timeout: false,
  });

  assert.ok(response.ok, `${method} ${path}: ${response.status} ${response.ok ? '' : await response.text()}`);

  return (await response.json()) as Answer;
}

/** Puts a sandbox to sleep now, also while it works. */
export const pause = (id: string) => host<{ state: string }>('POST', `/sandboxes/${id}/pause`);

export const stateOf = async (id: string) => (await host<{ state: string }>('GET', `/sandboxes/${id}`)).state;

/**
 * Lets the test files that call this run one after another: the server has room for a few new sandboxes at a time. Wait
 * for it before the first test or hook, whose time is limited.
 */
export async function takeTurns() {
  if (!live) return;
  const turn = '/tmp/vm-live-turn';

  const taken = () =>
    writeFile(turn, '', { flag: 'wx' }).then(
      () => true,
      () => false,
    );

  while (!(await taken())) await delay(500);
  after(() => rm(turn, { force: true }));
}
