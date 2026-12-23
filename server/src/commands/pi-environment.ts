import { posix } from 'node:path';

import type { Context } from '@earendil-works/chord/context';
import {
  err,
  type ExecutionEnv,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  type Result,
  type Shell,
} from '@earendil-works/pi-durable/env';

import { type ToolHost, toolWorkspace } from '../core/tool-host.ts';
import { MAX_FILE_BYTES } from '../sandboxes/provider.ts';
import { tempPath } from './supervisor.ts';

async function request<T>(context: Context, body: (signal: AbortSignal) => Promise<T>): Promise<Result<T, FileError>> {
  const timeout = AbortSignal.timeout(5_000);
  const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;

  try {
    if (signal.aborted) return err(new FileError('aborted', 'File operation aborted'));

    return ok(await body(signal));
  } catch (error) {
    return err(error instanceof FileError ? error : new FileError('unknown', 'Sandbox file operation failed'));
  }
}

const unsupported = async (): Promise<Result<never, FileError>> =>
  err(new FileError('not_supported', 'Unsupported sandbox filesystem operation'));

const noShell: Shell['exec'] = async () =>
  err(new ExecutionError('spawn_error', 'Shell requires a native tool invocation'));

/** The session's sandbox as Pi's own tools see it. Only a tool call that may run commands passes `exec`. */
export async function environment(host: ToolHost, exec: Shell['exec'] = noShell): Promise<ExecutionEnv> {
  const sandbox = await toolWorkspace(host);
  const cwd = await sandbox.root();

  const fileInfo: ExecutionEnv['fileInfo'] = (path, context) =>
    request(context, (signal) => sandbox.info(path, signal));

  const readBinaryFile: ExecutionEnv['readBinaryFile'] = (path, context) =>
    request(context, (signal) => sandbox.readBytes(path, signal));

  return {
    id: sandbox.id,
    cwd,
    exec,
    fileInfo,
    readBinaryFile,
    absolutePath: async (path) => ok(posix.resolve(cwd, path)),
    joinPath: async (parts) => ok(posix.join(...parts)),
    async exists(path, context) {
      const result = await fileInfo(path, context);

      if (result.ok) return ok(true);

      return result.error.code === 'not_found' ? ok(false) : result;
    },
    async readTextFile(path, context) {
      const bytes = await readBinaryFile(path, context);

      return bytes.ok ? ok(new TextDecoder().decode(bytes.value)) : bytes;
    },
    async openBinaryReader(path, options, context) {
      const metadata = await fileInfo(path, context);

      if (!metadata.ok) return metadata;

      if (metadata.value.kind === 'directory' || (metadata.value.kind === 'symlink' && options?.noFollow))
        return err(new FileError('invalid', 'Expected a regular text file'));

      if (metadata.value.size > MAX_FILE_BYTES)
        return err(new FileError('not_supported', 'File is over 5 MiB; read parts of it with bash'));
      const content = await readBinaryFile(path, context);

      if (!content.ok) return content;
      const bytes = content.value;

      return ok({
        info: async () => ok({ ...metadata.value, kind: 'file', size: bytes.length }),
        read: async (offset, length) => ok(bytes.slice(offset, offset + length)),
        scanLines: async ({ startLine, endLine }) => {
          const scanner = new LineScanner(startLine, endLine);
          scanner.push(bytes);

          return ok(scanner.finish());
        },
        close: async () => {},
      });
    },
    writeFile: (path, content, context) =>
      content instanceof Uint8Array
        ? unsupported()
        : request(context, (signal) => sandbox.write(path, content, signal)),
    createDir: (path, _options, context) => request(context, (signal) => sandbox.mkdir(path, signal)),
    createTempDir(prefix, context) {
      const path = tempPath(sandbox.id, (prefix ?? 'tmp-') + crypto.randomUUID());

      return request(context, async (signal) => {
        await sandbox.mkdir(path, signal);

        return path;
      });
    },
    canonicalPath: unsupported,
    openTextLineReader: unsupported,
    readTextLines: unsupported,
    appendFile: unsupported,
    truncateFile: unsupported,
    flushFile: unsupported,
    flushDir: unsupported,
    renameFile: unsupported,
    listDir: unsupported,
    openDirReader: unsupported,
    watch: unsupported,
    remove: unsupported,
    createTempFile: unsupported,
    cleanup: async () => {},
  };
}
