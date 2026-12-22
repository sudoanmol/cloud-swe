/**
 * Path: server/test/sandbox-tools.ts
 * Used by: server/test/{background.test,command-recovery.test,lifecycle.test,sandbox,sandbox-reader}.ts.
 * Purpose: The Docker sandbox double file and command routes, and the request bodies they accept.
 */

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, resolve } from 'node:path';

import { FileBytes, FileContent, MAX_FILE_BYTES, RemoteFileInfo } from '@cloud-swe/protocol/tools';
import { z } from 'zod';

import { DockerExecResult } from '../src/workspaces/docker.ts';
import { networkEnv, setHeaders } from './sandbox-network.ts';
import { track } from './sandbox-state.ts';

// The Worker's own bounds on what it accepts back.
const STDOUT_LIMIT = DockerExecResult.shape.stdout.maxLength ?? 0;
const TEXT_LIMIT = FileContent.shape.content.maxLength ?? 0;

const DockerPath = z.strictObject({ path: z.string().min(1).max(4096) });

export const DockerCommand = z.strictObject({ command: z.string().min(1).max(100_000) });

// E2B's limits: hosts with headers per sandbox, and a header value's length.
const DockerHeaders = z.strictObject({
  headers: z
    .record(z.string(), z.record(z.string(), z.string().max(2048)))
    .refine((headers) => Object.keys(headers).length <= 10),
});

const DockerFileWrite = z.strictObject({
  path: z.string().min(1).max(4096),
  content: z.string().max(MAX_FILE_BYTES),
});

const DockerExec = DockerCommand.extend({ timeoutMs: z.number().int().positive().max(60_000) });

export const DockerTtl = z.strictObject({ ttlSeconds: z.number().int().positive() });

async function boundedBody(request: IncomingMessage): Promise<string> {
  let text = '';

  for await (const chunk of request) {
    text += chunk.toString();

    if (Buffer.byteLength(text) > 7_000_000) throw new Error('Body too large');
  }

  return text;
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

  if (route === 'commands' && request.method === 'POST') {
    const { command } = DockerCommand.parse(JSON.parse(await boundedBody(request)));

    const child = spawn('bash', ['-lc', command], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: commandEnv(id, root),
    });

    await new Promise<void>((done, fail) => {
      child.once('spawn', done);
      child.once('error', fail);
    });
    child.unref();
    track(id, child.pid);
    response.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ started: true }));

    return;
  }

  if (route === 'exec' && request.method === 'POST') {
    const result = await exec(id, root, DockerExec.parse(JSON.parse(await boundedBody(request))));
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));

    return;
  }

  if (route === 'headers' && request.method === 'POST') {
    setHeaders(id, DockerHeaders.parse(JSON.parse(await boundedBody(request))).headers);
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ written: true }));

    return;
  }

  if (route === 'directory' && request.method === 'POST') {
    const input = DockerPath.parse(JSON.parse(await boundedBody(request)));
    const path = await filePath(root, id, input.path, true);
    await mkdir(path, { recursive: true, mode: 0o700 });
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ written: true }));

    return;
  }

  if (route === 'file' && request.method === 'POST') {
    const input = DockerFileWrite.parse(JSON.parse(await boundedBody(request)));
    const path = await filePath(root, id, input.path, true);
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW);

    try {
      await file.writeFile(input.content);
    } finally {
      await file.close();
    }

    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ written: true }));

    return;
  }

  const path = await filePath(root, id, search.get('path') ?? '.');

  if (route === 'info' && request.method === 'GET') {
    const file = await stat(path);

    const body = RemoteFileInfo.parse({
      name: basename(path),
      path,
      kind: file.isDirectory() ? 'directory' : 'file',
      size: file.size,
      mtimeMs: file.mtimeMs,
    });

    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

    return;
  }

  if (route === 'bytes' && request.method === 'GET') {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

    try {
      const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);

      if (bytesRead > MAX_FILE_BYTES) throw new Error('File too large');
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(
          JSON.stringify(
            FileBytes.parse({ content: bytes.subarray(0, bytesRead).toString('base64'), encoding: 'base64' }),
          ),
        );
    } finally {
      await file.close();
    }

    return;
  }

  if (route === 'file' && request.method === 'GET') {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

    try {
      const bytes = Buffer.alloc(TEXT_LIMIT + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);

      if (bytesRead > TEXT_LIMIT) throw new Error('File too large');
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(FileContent.parse({ content: bytes.subarray(0, bytesRead).toString('utf8') })));
    } finally {
      await file.close();
    }

    return;
  }

  response.writeHead(404).end();
}
