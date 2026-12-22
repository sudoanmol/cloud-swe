/**
 * Path: server/test/sandbox-reader.ts
 * Used by: server/test/{anthropic-live.test,background-recovery.test,background.test,codemode.test,command-outage.test,command-recovery.test,credentials.test,delta-stream.test,environment-delivery.test,git-env,github-access.test,initial-repo.test,killed-server.test,lifecycle.test,provider-live.test,sandbox-cap.test,sandbox-reads.test,sandbox-sweep.test,tool-images.test,workspace.test}.ts.
 * Purpose: The Docker sandbox double as a test reads it, past the server: files, supervisor progress, scripts of its own, and the sandboxes to delete afterwards.
 */

import { CommandIdentity } from '@cloud-swe/protocol';
import { FileContent, ShellProgress } from '@cloud-swe/protocol/tools';

import { commandPrefix } from '../src/sandbox/runner.ts';
import { waitFor } from './rig.ts';
import { DockerCommand } from './sandbox-tools.ts';
import { realFetch } from './server.ts';

const sandboxUrl = (workspaceId: string, route: string) =>
  new URL(`/workspaces/${workspaceId}/${route}`, process.env.DOCKER_SANDBOX_URL ?? 'http://sandbox:9000');

/** A file in the Docker sandbox double, read past the server; undefined when it can't be read. */
export async function sandboxFile(workspaceId: string, path: string): Promise<string | undefined> {
  const response = await realFetch(sandboxUrl(workspaceId, 'file?path=' + encodeURIComponent(path)), {
    headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN ?? ''}` },
  });

  return response.ok ? FileContent.parse(await response.json()).content : undefined;
}

/**
 * The sandboxes a test made in a Docker double, so it can delete them when it ends: all tests share one container,
 * and deleting a sandbox kills what still runs there. `note` takes each outbound request the server sends;
 * `add` takes a sandbox made straight in the shared double.
 */
export function sandboxLedger() {
  const made = new Map<string, string>();

  return {
    note(method: string, url: string, authorization: string | null) {
      const { origin, pathname } = new URL(url);

      if (method === 'PUT' && /^\/workspaces\/[^/]+$/.test(pathname)) made.set(origin + pathname, authorization ?? '');
    },
    add(workspaceId: string) {
      made.set(sandboxUrl(workspaceId, '').href.replace(/\/$/, ''), `Bearer ${process.env.DOCKER_SANDBOX_TOKEN ?? ''}`);
    },
    async deleteAll() {
      await Promise.all(
        [...made].map(([url, authorization]) =>
          realFetch(url, { method: 'DELETE', headers: { Authorization: authorization } }).catch(() => undefined),
        ),
      );
      made.clear();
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
  const text = await sandboxFile(identity.workspaceId, commandPrefix(identity) + '.json');

  return text === undefined ? undefined : ShellProgress.parse(JSON.parse(text));
}

/** Runs a script in the session's sandbox (outside any Pi tool) and returns its output and exit code. */
export async function sandboxRun(workspaceId: string, script: string, timeoutMs = 30_000) {
  const name = crypto.randomUUID();
  const command = `( ${script} ) > .${name}.out 2>&1; echo $? > .${name}.rc`;

  const started = await realFetch(sandboxUrl(workspaceId, 'commands'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN ?? ''}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ command }),
  });

  if (!started.ok) throw new Error('Sandbox command failed to start');
  const code = await waitFor(() => sandboxFile(workspaceId, `.${name}.rc`), undefined, timeoutMs);

  return { code: Number.parseInt(code, 10), output: (await sandboxFile(workspaceId, `.${name}.out`)) ?? '' };
}
