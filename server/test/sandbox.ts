/**
 * Path: server/test/sandbox.ts
 * Used by: compose.yaml (the sandbox service).
 * Purpose: The Docker sandbox double service, started by compose.yaml, mimicking E2B provisioning and its pause lifecycle.
 */

import { access, constants, mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { WorkspaceId } from '@cloud-swe/protocol';
import { z } from 'zod';

import { DockerCreate, DockerListed, DockerWorkspaceInfo } from '../src/workspaces/docker.ts';
import { startNetwork } from './sandbox-network.ts';
import * as boxes from './sandbox-state.ts';
import { DockerTtl, sandboxTools } from './sandbox-tools.ts';

const token = process.env.DOCKER_SANDBOX_TOKEN;

if (!token) throw new Error('DOCKER_SANDBOX_TOKEN required');

// Where a test's sandboxes find their internet; the real one without it.
const Internet = z.url().optional();

async function body(request: IncomingMessage) {
  let text = '';

  for await (const chunk of request) text += chunk.toString();

  return text;
}

async function answer(request: IncomingMessage, response: ServerResponse) {
  if (request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401).end();

    return;
  }

  if (request.method === 'GET' && request.url === '/health') {
    try {
      await access('/workspace', constants.R_OK | constants.W_OK);
      response.writeHead(200).end();
    } catch {
      response.writeHead(503).end();
    }

    return;
  }

  const url = new URL(request.url ?? '/', 'http://sandbox');

  if (request.method === 'GET' && url.pathname === '/workspaces') {
    const listed = DockerListed.parse(boxes.list(url.searchParams.get('installationId') ?? ''));
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(listed));

    return;
  }

  const operation = /^\/workspaces\/([^/]+)\/(file|bytes|info|directory|commands|exec|headers)$/.exec(url.pathname);
  const operationId = WorkspaceId.safeParse(operation?.[1]);

  if (operation && operationId.success) {
    // A paused or starting machine serves nothing. Unlike E2B, a call doesn't resume it.
    if (boxes.stateOf(operationId.data) !== 'running') {
      response.writeHead(boxes.stateOf(operationId.data) === null ? 404 : 409).end();

      return;
    }

    try {
      await sandboxTools(request, response, operationId.data, operation[2] ?? '', url.searchParams);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      response.writeHead(code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 400).end();
    }

    return;
  }

  const lifecycle = /^\/workspaces\/([^/]+)(?:\/(stop|resume|ttl))?$/.exec(url.pathname);
  const id = WorkspaceId.safeParse(lifecycle?.[1]);
  const action = lifecycle?.[2];

  if (!id.success) {
    response.writeHead(404).end();

    return;
  }

  const root = `/workspace/${id.data}`;

  try {
    if (request.method === 'PUT' && !action) {
      const { installationId } = DockerCreate.parse(JSON.parse((await body(request)) || '{}'));
      await mkdir(root, { recursive: true, mode: 0o700 });
      boxes.create(id.data, installationId, Internet.parse(request.headers['x-test-internet']));
    } else await access(root, constants.R_OK | constants.W_OK);
  } catch {
    response.writeHead(request.method === 'PUT' ? 503 : 404).end();

    return;
  }

  if (boxes.stateOf(id.data) === null) {
    response.writeHead(404).end();

    return;
  }

  // `stop` is for test control; the server only renews, resumes and deletes.
  const ttl = action ? DockerTtl.partial().parse(JSON.parse((await body(request)) || '{}')).ttlSeconds : undefined;

  if (request.method === 'POST' && action === 'stop') boxes.stop(id.data);

  if (request.method === 'POST' && action === 'resume') boxes.resume(id.data, ttl);

  if (request.method === 'POST' && action === 'ttl' && ttl) boxes.renew(id.data, ttl);

  const state = boxes.stateOf(id.data) ?? 'stopped';

  if (request.method === 'DELETE') boxes.remove(id.data);

  response
    .writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify(DockerWorkspaceInfo.parse({ provider: 'docker', id: id.data, state, root })));
}

await startNetwork();

// Every test shares this process, so a request that fails, such as one cut off when its server is killed, must not end it.
createServer((request, response) => {
  answer(request, response).catch((error) => {
    console.error(request.method, request.url, error);
    response.destroy();
  });
}).listen(9000, '0.0.0.0');
