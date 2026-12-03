/**
 * Path: server/relay/github-token.ts
 * Used by: nothing in this tree; it runs on its own host, off Cloudflare (docs/architecture.md, "Sign-in token relay").
 * Purpose: Sends the Worker's GitHub sign-in code exchange to github.com from an address GitHub doesn't refuse, and keeps nothing.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** The one path the relay serves, the same as GitHub's. */
export const RELAY_PATH = '/login/oauth/access_token';

const GITHUB_TOKEN_URL = `https://github.com${RELAY_PATH}`;

// A code exchange is a few hundred bytes of form fields.
const MAX_BODY_BYTES = 16 * 1024;

const UPSTREAM_TIMEOUT_MS = 10_000;

/** One JSON line per exchange, for journald. Only the status, timing and a fault's name: never a header or body. */
function log(fields: Record<string, string | number>) {
  // oxlint-disable-next-line eslint/no-console -- the relay's one log sink.
  console.log(JSON.stringify(fields));
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compares hashes, so neither the time taken nor a length mismatch says how much of the key was right. */
const sameKey = (given: string | undefined, key: string) =>
  given !== undefined && timingSafeEqual(digest(given), digest(`Bearer ${key}`));

/** The body, or undefined once it passes MAX_BODY_BYTES. */
async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;

    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(bytes);
  }

  return Buffer.concat(chunks).toString('utf8');
}

function finish(response: ServerResponse, status: number, body = '', type = 'text/plain') {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
}

/**
 * Forwards `POST /login/oauth/access_token` with `Authorization: Bearer <key>` to GitHub and returns GitHub's answer
 * unchanged. Only the form body goes on, never the relay's key. Each exchange logs GitHub's status and nothing else,
 * since the body carries the app's client secret and the answer a user token.
 */
export function relayHandler(key: string, send: typeof fetch = fetch) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== 'POST' || request.url !== RELAY_PATH) return finish(response, 404);

    if (!sameKey(request.headers.authorization, key)) return finish(response, 401);

    const body = await readBody(request);

    if (body === undefined) return finish(response, 413);
    const started = Date.now();

    try {
      const answer = await send(GITHUB_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      log({ event: 'exchange', status: answer.status, ms: Date.now() - started });
      finish(response, answer.status, await answer.text(), answer.headers.get('Content-Type') ?? 'application/json');
    } catch (error) {
      log({
        event: 'exchange_failed',
        error: error instanceof Error ? error.name : 'unknown',
        ms: Date.now() - started,
      });
      finish(response, 502);
    }

    return undefined;
  };
}

if (import.meta.main) {
  const key = process.env.RELAY_KEY;
  const port = Number(process.env.RELAY_PORT);

  if (!key || key.length < 32 || !Number.isInteger(port)) {
    throw new Error('Set RELAY_KEY (32 or more characters) and RELAY_PORT');
  }

  const relay = relayHandler(key);

  // It is public, so a slow or crowding client gets cut off: an exchange is one small request a few times a day.
  const server = createServer(
    {
      headersTimeout: 5_000,
      requestTimeout: 15_000,
      keepAliveTimeout: 1_000,
      maxHeaderSize: 8 * 1024,
      // Node checks the two timeouts above only this often (30 s by default).
      connectionsCheckingInterval: 1_000,
    },
    (request, response) => {
      // A client that hangs up mid-body only loses its own request.
      relay(request, response).catch(() => response.destroy());
    },
  );

  server.maxConnections = 32;
  // Loopback only: the public address in front of it (Tailscale Funnel) is the one way in.
  server.listen(port, '127.0.0.1');
}
