/**
 * Path: server/test/sandbox-internet.ts
 * Used by: server/test/git-env.ts.
 * Purpose: The internet a test gives its Docker sandboxes: a server in the test process that answers every HTTPS request a command there makes, after the double has added the host's headers.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import { Readable } from 'node:stream';

import { Request as WorkerRequest, type Response as WorkerResponse } from 'miniflare';

import { INTERNET_HOST } from './sandbox-network.ts';

export async function sandboxInternet(answer: (request: WorkerRequest) => Promise<WorkerResponse> | WorkerResponse) {
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];

    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const { [INTERNET_HOST]: host, 'transfer-encoding': _chunked, ...headers } = incoming.headers;

    const response = await answer(
      new WorkerRequest(`https://${String(host)}${incoming.url}`, {
        method: incoming.method,
        headers: Object.entries(headers).map(([name, value]): [string, string] => [name, String(value)]),
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      }),
    );

    outgoing.writeHead(response.status, Object.fromEntries(response.headers));

    if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
    else outgoing.end();
  });

  await new Promise<void>((listening) => {
    server.listen(0, '0.0.0.0', listening);
  });

  // SAFETY: a server listening on a TCP port has an AddressInfo.
  const url = `http://${hostname()}:${(server.address() as AddressInfo).port}`;

  return {
    /** The Worker's own request, which connects a sandbox it creates to this internet. */
    connected: (request: WorkerRequest) => {
      const headers = new Headers([...request.headers]);
      headers.set('x-test-internet', url);

      return new WorkerRequest(request, { headers: [...headers] });
    },
    close: () => server.close(),
  };
}
