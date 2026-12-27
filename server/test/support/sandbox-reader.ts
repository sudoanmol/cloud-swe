import { CommandIdentity, commandPrefix, ShellProgress } from '../../src/commands/supervisor.ts';
import { DockerWorkspaceInfo } from '../../src/sandboxes/docker.ts';
import { FileContent } from '../../src/sandboxes/provider.ts';
import { waitFor } from './rig.ts';
import { DockerCommand } from './sandbox-tools.ts';
import { DOCKER, realFetch } from './server.ts';

/** A request straight to the Docker sandbox double, past the server and whatever answers its requests. */
export const sandboxFetch = (workspaceId: string, route = '', init: RequestInit = {}) =>
  realFetch(new URL(`/workspaces/${workspaceId}${route}`, DOCKER.DOCKER_SANDBOX_URL), {
    ...init,
    headers: { Authorization: `Bearer ${DOCKER.DOCKER_SANDBOX_TOKEN}`, 'Content-Type': 'application/json' },
  });

/** Wakes a sandbox that may sleep, for a look inside it past the server. */
export const wakeSandbox = (workspaceId: string) =>
  waitFor(async () => {
    const response = await sandboxFetch(workspaceId, '/resume', { method: 'POST', body: '{}' });

    return DockerWorkspaceInfo.parse(await response.json()).state === 'running' || undefined;
  });

/** Waits until a sandbox sleeps. */
export const sandboxSleeps = (workspaceId: string) =>
  waitFor(
    async () => DockerWorkspaceInfo.parse(await (await sandboxFetch(workspaceId, '')).json()).state,
    (state) => state === 'stopped',
  );

/** A file in the Docker sandbox double, read past the server; undefined when it can't be read. */
export async function sandboxFile(workspaceId: string, path: string): Promise<string | undefined> {
  const response = await sandboxFetch(workspaceId, '/file?path=' + encodeURIComponent(path));

  return response.ok ? FileContent.parse(await response.json()).content : undefined;
}

/**
 * The sandboxes a test made in a Docker double, so it can delete them when it ends: all tests share one container,
 * and deleting a sandbox kills what still runs there. `note` takes each outbound request the server sends;
 * `add` takes a sandbox made straight in the shared double.
 */
export function sandboxLedger() {
  const made = new Set<string>();

  return {
    note(method: string, url: string) {
      const id = /^\/workspaces\/([^/]+)$/.exec(new URL(url).pathname)?.[1];

      if (method === 'PUT' && id) made.add(id);
    },
    add: (workspaceId: string) => void made.add(workspaceId),
    async [Symbol.asyncDispose]() {
      await Promise.all([...made].map((id) => sandboxFetch(id, '', { method: 'DELETE' }).catch(() => undefined)));
    },
  };
}

/** The workspace and operation a supervisor command sent to the Docker double's /commands route runs for. */
export function commandIdentity(body: string) {
  const { command } = DockerCommand.parse(JSON.parse(body));

  return CommandIdentity.parse({
    workspaceId: /"workspaceId":"([a-f0-9-]+)"/.exec(command)?.[1],
    operationId: /"operationId":"([a-f0-9-]+)"/.exec(command)?.[1],
  });
}

/** The supervisor's progress file for a command, or undefined before it exists. */
export async function commandProgress(
  identity: ReturnType<typeof CommandIdentity.parse>,
): Promise<ShellProgress | undefined> {
  const text = await sandboxFile(identity.workspaceId, commandPrefix({ records: '/tmp' }, identity) + '.json');

  return text === undefined ? undefined : ShellProgress.parse(JSON.parse(text));
}

/** Runs a script in the session's sandbox (outside any tool) and returns its output and exit code. */
export async function sandboxRun(workspaceId: string, script: string, timeoutMs = 30_000) {
  const name = crypto.randomUUID();
  // Moved into place, or the code could be read before it is written.
  const command = `( ${script} ) > .${name}.out 2>&1; echo $? > .${name}.new; mv .${name}.new .${name}.rc`;

  const started = await sandboxFetch(workspaceId, '/commands', { method: 'POST', body: JSON.stringify({ command }) });

  if (!started.ok) throw new Error('Sandbox command failed to start');
  const code = await waitFor(() => sandboxFile(workspaceId, `.${name}.rc`), undefined, timeoutMs);

  return { code: Number.parseInt(code, 10), output: (await sandboxFile(workspaceId, `.${name}.out`)) ?? '' };
}
