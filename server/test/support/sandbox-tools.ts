import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, open, realpath, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, resolve } from 'node:path';

import { z } from 'zod';

import { DockerExecResult } from '../../src/sandboxes/docker.ts';
import { FileContent, MAX_FILE_BYTES, MAX_TRANSFER_BYTES, RemoteFileInfo } from '../../src/sandboxes/provider.ts';
import { networkEnv, setHeaders } from './sandbox-network.ts';
import { track } from './sandbox-state.ts';

// The server's own bounds on what it accepts back.
const STDOUT_LIMIT = DockerExecResult.shape.stdout.maxLength ?? 0;
const TEXT_LIMIT = FileContent.shape.content.maxLength ?? 0;
const DockerPath = z.strictObject({ path: z.string().min(1).max(4096) });
// `heard` keeps the answer to a dispatch open until the command ends.
export const DockerCommand = z.strictObject({
  command: z.string().min(1).max(100_000),
  heard: z.literal(true).optional(),
});

// E2B's limits: hosts with headers per sandbox, and a header value's length.
const DockerHeaders = z.strictObject({
  headers: z
    .record(z.string(), z.record(z.string(), z.string().max(2048)))
    .refine((headers) => Object.keys(headers).length <= 10),
});

const DockerFileWrite = z.strictObject({
  path: z.string().min(1).max(4096),
  // Base64 takes four characters for three bytes.
  content: z.string().max(Math.ceil(MAX_TRANSFER_BYTES / 3) * 4),
  base64: z.literal(true).optional(),
});

const DockerReadLimit = z.coerce.number().int().nonnegative().max(MAX_TRANSFER_BYTES).default(MAX_FILE_BYTES);
const DockerExec = DockerCommand.extend({ timeoutMs: z.number().int().positive().max(60_000) });
export const DockerTtl = z.strictObject({ ttlSeconds: z.number().int().positive() });

/** The request's JSON; an empty body is an empty object. */
export async function requestJson(request: IncomingMessage): Promise<unknown> {
  let text = '';

  for await (const chunk of request) text += chunk.toString();

  return JSON.parse(text || '{}');
}

export function answerJson(response: ServerResponse, value: unknown) {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

/** The first `limit` bytes of a file at most; a larger one is refused, as is a link to one. */
async function fileBytes(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);

    if (bytesRead > limit) throw new Error('File too large');

    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function filePath(root: string, id: string, input: string, writing = false) {
  if (input.startsWith('/tmp/cloud-swe-' + id + '-')) {
    if (input.split('/').includes('..') || input.includes('\0')) throw new Error('Invalid temporary path');

    return input;
  }

  const path = resolve(root, input);

  if (path !== root && !path.startsWith(root + '/')) throw new Error('Path outside workspace');

  if (writing) await mkdir(dirname(path), { recursive: true });

  const parent = path === root ? root : await realpath(dirname(path));

  if (parent !== root && !parent.startsWith(root + '/')) throw new Error('Symlink outside workspace');

  return path;
}

// Never the service's own environment, which holds its control-plane token.
const commandEnv = (id: string, home: string) => ({ PATH: process.env.PATH, HOME: home, ...networkEnv(id) });

/** Runs a short command to its end, like E2B's commands.run. */
async function exec(id: string, root: string, input: ReturnType<typeof DockerExec.parse>) {
  const child = spawn('bash', ['-lc', input.command], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: commandEnv(id, root),
  });

  let stdout = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-STDOUT_LIMIT);
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), input.timeoutMs);

  const exitCode = await new Promise<number>((done) => {
    child.once('error', () => done(127));
    child.once('close', (code) => done(code ?? 137));
  });

  clearTimeout(timer);

  return { exitCode, stdout };
}

export async function sandboxTools(
  request: IncomingMessage,
  response: ServerResponse,
  id: string,
  route: string,
  search: URLSearchParams,
): Promise<void> {
  const root = '/workspace/' + id;
  await stat(root);

  if (request.method === 'POST') {
    const body = await requestJson(request);

    switch (route) {
      case 'commands': {
        const { command, heard } = DockerCommand.parse(body);

        const child = spawn('bash', ['-lc', command], {
          cwd: root,
          detached: true,
          stdio: 'ignore',
          env: commandEnv(id, root),
        });

        await once(child, 'spawn');
        child.unref();
        track(id, child.pid);

        if (!heard) break;
        child.once('exit', () => response.end());
        response.writeHead(200).flushHeaders();

        return;
      }

      case 'exec':
        return answerJson(response, await exec(id, root, DockerExec.parse(body)));

      case 'headers':
        setHeaders(id, DockerHeaders.parse(body).headers);
        break;

      case 'directory':
        await mkdir(await filePath(root, id, DockerPath.parse(body).path, true), { recursive: true, mode: 0o700 });
        break;

      case 'file': {
        const input = DockerFileWrite.parse(body);
        const path = await filePath(root, id, input.path, true);
        const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
        await writeFile(path, Buffer.from(input.content, input.base64 ? 'base64' : 'utf8'), { flag });
        break;
      }

      default:
        return void response.writeHead(404).end();
    }

    return void response.writeHead(204).end();
  }

  const path = await filePath(root, id, search.get('path') ?? '.');

  switch (route) {
    case 'info': {
      const file = await stat(path);

      return answerJson(
        response,
        RemoteFileInfo.parse({
          name: basename(path),
          path,
          kind: file.isDirectory() ? 'directory' : 'file',
          size: file.size,
          mtimeMs: file.mtimeMs,
        }),
      );
    }

    case 'bytes': {
      // Read before the answer starts, so a refused file still gets its status.
      const bytes = await fileBytes(path, DockerReadLimit.parse(search.get('maxBytes') ?? undefined));

      return void response.writeHead(200).end(bytes);
    }

    case 'file':
      return answerJson(response, FileContent.parse({ content: (await fileBytes(path, TEXT_LIMIT)).toString() }));

    default:
      return void response.writeHead(404).end();
  }
}
