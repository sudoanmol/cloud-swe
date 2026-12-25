import { Buffer } from 'node:buffer';

import {
  AuthenticationError,
  CommandExitError,
  FileType,
  InvalidArgumentError,
  NotEnoughSpaceError,
  NotFoundError,
  Sandbox,
  SandboxError,
  type SandboxNetworkRule,
} from 'e2b';

import { quote } from '../lib/text.ts';
import { isRefusal, WorkspaceError } from './errors.ts';
import {
  checkFileSize,
  FileContent,
  FileError,
  fileLimit,
  type CreateStamp,
  type ListedSandbox,
  type Provider,
  type ProviderKeys,
  RemoteFileInfo,
  type SandboxApi,
  startHeard,
  statusError,
} from './provider.ts';
import { IDLE_TTL_SECONDS } from './settings.ts';
import type { SessionCreation } from './store.ts';

// E2B has no idempotency key on create, so a lost create is found again by this metadata.
const WORKSPACE_METADATA = 'cloudSweWorkspace';

// The installation that created the sandbox. Production, local dev and test runs share one E2B account, each with an ID
// of its own, so the orphan sweep lists only the sandboxes that carry its own.
const INSTALLATION_METADATA = 'cloudSweInstallation';

function apiKey(env: ProviderKeys): string {
  if (!env.E2B_API_KEY) throw new WorkspaceError('configuration');

  return env.E2B_API_KEY;
}

async function create(
  env: ProviderKeys,
  creation: SessionCreation,
  { installationId }: CreateStamp,
  signal: AbortSignal,
) {
  try {
    const { sandboxId } = await Sandbox.create(creation.template, {
      apiKey: apiKey(env),
      signal,
      timeoutMs: IDLE_TTL_SECONDS.e2b * 1000,
      metadata: { [WORKSPACE_METADATA]: creation.workspaceId, [INSTALLATION_METADATA]: installationId },
      lifecycle: { onTimeout: 'pause', autoResume: false },
    });

    return sandboxId;
  } catch (error) {
    // A refusal means no sandbox exists, so the caller may release its slot.
    if (
      error instanceof AuthenticationError ||
      (error instanceof SandboxError && error.statusCode !== undefined && isRefusal(error.statusCode))
    )
      throw new WorkspaceError('refused');
    throw error;
  }
}

async function recover(env: ProviderKeys, creation: SessionCreation, signal: AbortSignal) {
  const pages = Sandbox.list({
    apiKey: apiKey(env),
    limit: 2,
    query: { metadata: { [WORKSPACE_METADATA]: creation.workspaceId } },
  });

  const matches = await pages.nextItems({ signal });

  // Never guess which sandbox belongs to an intent, or treat a truncated result as absence.
  if (pages.hasNext || matches.length > 1) throw new WorkspaceError('uncertain');

  return matches[0]?.sandboxId ?? null;
}

/** Running and paused ones, every page. */
async function list(env: ProviderKeys, installationId: string, signal: AbortSignal) {
  const pages = Sandbox.list({ apiKey: apiKey(env), query: { metadata: { [INSTALLATION_METADATA]: installationId } } });
  const listed: ListedSandbox[] = [];

  while (pages.hasNext)
    for (const { sandboxId, metadata, startedAt } of await pages.nextItems({ signal }))
      listed.push({ sandboxId, installationId: metadata[INSTALLATION_METADATA], startedAt: startedAt.getTime() });

  return listed;
}

async function inspect(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
  try {
    const { state } = await Sandbox.getInfo(sandboxId, { apiKey: apiKey(env), signal });

    switch (state) {
      case 'running':
        return 'running';
      case 'paused':
        return 'stopped';
      default:
        throw new WorkspaceError('invalid_response');
    }
  } catch (error) {
    if (error instanceof NotFoundError) return 'deleted';
    throw error;
  }
}

/** A file's bytes; one over the limit is given up on as soon as it passes it. */
async function boundedBytes(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;

  for await (const chunk of body) {
    size += chunk.byteLength;
    checkFileSize(size, limit);
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

/** Connecting resumes a paused sandbox and only ever raises its deadline, to at least five minutes by default. */
const connect = (env: ProviderKeys, sandboxId: string, signal: AbortSignal, timeoutMs?: number) =>
  Sandbox.connect(sandboxId, { apiKey: apiKey(env), signal, timeoutMs });

function open(env: ProviderKeys, sandboxId: string): SandboxApi {
  type Client = Awaited<ReturnType<typeof connect>>;

  // Each call connects, because connecting resumes a paused sandbox: a command being polled continues after E2B pauses
  // the sandbox at its plan's limit. Callers must therefore only reach the sandbox when it may run: a run's tools and keep-alive, or stopping orphans.
  async function on<Result>(signal: AbortSignal, call: (client: Client) => Promise<Result>): Promise<Result> {
    try {
      return await call(await connect(env, sandboxId, signal));
    } catch (error) {
      if (error instanceof FileError) throw error;

      if (error instanceof NotFoundError) throw statusError(404);
      if (error instanceof NotEnoughSpaceError) throw statusError(507);
      throw statusError(error instanceof InvalidArgumentError ? 400 : 500);
    }
  }

  const read = (path: string, signal: AbortSignal, maxBytes?: number) =>
    on(signal, async (client) =>
      boundedBytes(await client.files.read(path, { format: 'stream', signal }), fileLimit(maxBytes)),
    );

  return {
    readText: async (path, signal) => FileContent.parse({ content: (await read(path, signal)).toString() }).content,
    readBytes: read,
    write: async (path, content, signal, maxBytes) => {
      checkFileSize(Buffer.byteLength(content), fileLimit(maxBytes));
      const data = typeof content === 'string' ? content : new Blob([content]);

      return on(signal, async (client) => {
        try {
          await client.files.write(path, data, { signal });
        } catch (error) {
          if (!(error instanceof SandboxError && error.message.includes('permission denied'))) throw error;
          // E2B's file API opens files as root, and fs.protected_regular stops that reopening another user's file in a
          // sticky directory such as /tmp, even when told to write as its owner. Writing as root works in place, keeping
          // the file's mode and links, but hands it to root, so the owner is restored (verified live).
          const { owner, group } = await client.files.getInfo(path, { signal });
          await client.files.write(path, data, { signal, user: 'root' });
          await client.commands.run(`chown -- ${quote(`${owner}:${group}`)} ${quote(path)}`, { user: 'root', signal });
        }
      });
    },
    mkdir: (path, signal) =>
      on(signal, async (client) => {
        await client.files.makeDir(path, { signal });
      }),
    info: (path, signal) =>
      on(signal, async (client) => {
        const file = await client.files.getInfo(path, { signal });
        const kind = file.type === FileType.DIR ? 'directory' : 'file';

        return RemoteFileInfo.parse({
          path: file.path,
          name: file.name,
          size: file.size,
          mtimeMs: file.modifiedTime?.getTime() ?? 0,
          kind: file.symlinkTarget === undefined ? kind : 'symlink',
        });
      }),
    dispatch: async (command, signal, listener) => {
      // Detached: the process keeps running after this connection ends, and reports through its progress file.
      const start = (until: AbortSignal) =>
        on(until, (client) => client.commands.run(command, { background: true, timeoutMs: 0, signal: until }));

      if (!listener) return (await start(signal)).disconnect();
      const handle = await startHeard(signal, listener, start);
      // A non-zero exit rejects, and so does a dropped connection.
      void handle.wait().then(listener.ended, listener.ended);
    },
    exec: (command, timeoutMs) => {
      const signal = AbortSignal.timeout(timeoutMs + 5000);

      return on(signal, async (client) => {
        try {
          const { exitCode, stdout } = await client.commands.run(command, { timeoutMs, signal });

          return { exitCode, stdout };
        } catch (error) {
          // A non-zero exit is a result, not a failure of the call.
          if (error instanceof CommandExitError) return { exitCode: error.exitCode, stdout: String(error.stdout) };
          throw error;
        }
      });
    },
    // Replaces the sandbox's whole network configuration, of which we set nothing else. New connections get the headers
    // at once; one already open keeps the old ones.
    setHeaders: (headers) => {
      const signal = AbortSignal.timeout(10_000);
      const rules: Record<string, SandboxNetworkRule[]> = {};

      for (const [host, values] of Object.entries(headers)) rules[host] = [{ transform: { headers: values } }];

      return on(signal, async (client) => {
        await client.updateNetwork({ rules }, { signal });
      });
    },
  };
}

export const e2b: Provider = {
  recover,
  create,
  list,
  inspect,
  // Fails on a paused sandbox, as if it were missing.
  async renew(env, sandboxId, ttlSeconds, signal) {
    await Sandbox.setTimeout(sandboxId, ttlSeconds * 1000, { apiKey: apiKey(env), signal });
  },
  // Also what an active run renews with, because E2B pauses a sandbox at its plan's limit even mid-run.
  async resume(env, sandboxId, ttlSeconds, signal) {
    try {
      await connect(env, sandboxId, signal, ttlSeconds * 1000);
    } catch (error) {
      if (error instanceof NotFoundError) throw new WorkspaceError('expired');
      throw error;
    }
  },
  async sleep(env, sandboxId, signal) {
    await Sandbox.pause(sandboxId, { apiKey: apiKey(env), signal });
  },
  async delete(env, sandboxId, signal) {
    await Sandbox.kill(sandboxId, { apiKey: apiKey(env), signal });
  },
  open,
};
