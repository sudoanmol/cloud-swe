/**
 * Path: server/src/sandbox/network-proxy.ts
 * Used by: server/src/index.ts.
 * Purpose: The /net route the egress daemon forwards to: checks the session's network capability and the host, swaps each placeholder for its network secret in the named header (or, on GitHub's API hosts, for the GitHub App's token), relays the reply with the value redacted from its headers, appends the end-of-body trailer, and tells the Thread which Revyl device a request named. Mounted before bearer auth, like the Git proxy.
 */

import { Hostname } from '@cloud-swe/protocol/environments';
import type { Hono } from 'hono';

import { credentialsStub, type Env, threadStub } from '../env.ts';
import { deviceSeen } from './device.ts';
import { NONCE_BYTES, NONCE_HEADER, TOKEN_HEADER, TRAILER_BYTES } from './egress-daemon.ts';
import { GITHUB_API_HOSTS, GITHUB_PLACEHOLDER } from './egress.ts';

const PATH = /^\/net\/([0-9a-f-]{36})\/([a-z0-9.-]{1,253})(\/.*)?$/;

const NONCE = new RegExp(`^[0-9a-f]{${NONCE_BYTES * 2}}$`);

const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'host',
]);

// Routing and identity headers the Worker's own edge adds, plus ours; none reaches the upstream.
const DROPPED = new Set(['x-real-ip', 'true-client-ip', 'cdn-loop', TOKEN_HEADER, NONCE_HEADER]);

const PLAIN = { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' };

/** A refusal written before the request's nonce is known, or on the WebSocket path: the daemon sends it as it is. */
const text = (status: number, body: string) => new Response(body + '\n', { status, headers: PLAIN });

// The statuses a Response can't carry a body on, so they get no trailer; the daemon expects none for them.
const BODILESS = new Set([101, 204, 205, 304]);

type Swap = { header: string; placeholder: string; value: string };

/** A Basic credential is decoded, swapped and re-encoded; anything else is swapped in place. */
function swapped(value: string, swap: Swap): string {
  const basic = /^Basic\s+(\S+)$/i.exec(value)?.[1];

  if (basic) {
    try {
      const decoded = atob(basic);

      if (decoded.includes(swap.placeholder)) return 'Basic ' + btoa(decoded.replaceAll(swap.placeholder, swap.value));
    } catch {
      // Not base64: fall through to a plain swap.
    }
  }

  return value.replaceAll(swap.placeholder, swap.value);
}

function upstreamHeaders(request: Request, swaps: Swap[], websocket: boolean): Headers {
  const listed = new Set((request.headers.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase()));

  const headers = new Headers();

  request.headers.forEach((value, name) => {
    if (HOP.has(name) || DROPPED.has(name) || listed.has(name)) return;

    if (name.startsWith('cf-') || name.startsWith('x-forwarded-')) return;
    // Only the header each secret names; the query and body are never touched.
    const own = swaps.filter((swap) => swap.header.toLowerCase() === name);
    headers.set(name, own.reduce(swapped, value));
  });

  if (websocket) headers.set('upgrade', 'websocket');

  return headers;
}

const redacted = (value: string, swaps: Swap[]) =>
  swaps.reduce((text, swap) => text.replaceAll(swap.value, '[redacted]'), value);

function replyHeaders(upstream: Response, swaps: Swap[]): Headers {
  const headers = new Headers();

  // Each Set-Cookie arrives on its own; other repeated headers arrive joined.
  upstream.headers.forEach((value, name) => {
    if (HOP.has(name) || name === 'content-encoding' || name === 'content-length') return;
    // Best effort: an upstream that echoes the key in its body still returns it.
    headers.append(name, redacted(value, swaps));
  });

  return headers;
}

/**
 * The Workers runtime ends a response cleanly even when the upstream body breaks, so after the body comes the daemon's
 * nonce and a status byte (0 clean, 1 broken). The native IdentityTransformStream costs no Worker CPU per chunk.
 */
function withTrailer(body: ReadableStream<Uint8Array>, nonce: string): ReadableStream<Uint8Array> {
  const { readable, writable } = new IdentityTransformStream();
  const trailer = new Uint8Array(TRAILER_BYTES);
  trailer.set((nonce.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));

  void body
    .pipeTo(writable, { preventClose: true, preventAbort: true })
    .then(
      () => 0,
      () => 1,
    )
    .then(async (status) => {
      trailer[NONCE_BYTES] = status;
      const writer = writable.getWriter();
      await writer.write(trailer);
      await writer.close();
    })
    .catch(() => undefined);

  return readable;
}

/** The Worker's own reply once the nonce is known, trailed so the daemon passes the message on instead of a reset. */
const refusal = (nonce: string) => (status: number, body: string) =>
  new Response(withTrailer(new Blob([body + '\n']).stream(), nonce), { status, headers: PLAIN });

type Refuse = ReturnType<typeof refusal>;

const UNCHECKED = 'Network access could not be checked; try again';

/**
 * The swap that makes a GitHub API call the App's: the placeholder becomes the token of the installation on the
 * account the path names (`/repos/<owner>`, `/orgs/<owner>`, `/users/<owner>`), else the base repository's owner.
 * ponytail: a call that names no account, as GraphQL does, uses the base repository owner's installation, so `gh` on a
 * repository under another installed account is refused by GitHub. Reading the owner from the body is the upgrade.
 */
async function githubSwaps(env: Env, request: Request, path: string, baseRepo: string | null, refuse: Refuse) {
  const sent = request.headers.get('authorization') ?? '';
  const swap = { header: 'authorization', placeholder: GITHUB_PLACEHOLDER, value: '' };

  // Anonymous, or the user's own token from a variable: nothing to swap, so it goes as it came.
  if (swapped(sent, swap) === sent) return [];
  const named = /^\/(?:repos|orgs|users)\/([^/]+)/.exec(path)?.[1];
  const base = /^https:\/\/github\.com\/([^/]+)\//.exec(baseRepo ?? '')?.[1];
  const value = await credentialsStub(env).githubApiToken([named, base].filter((owner) => owner !== undefined));

  return value ? [{ ...swap, value }] : refuse(403, 'The GitHub App is not installed on any account');
}

/** The swaps this session allows for the request, or the response refusing it. Fails closed. */
async function authorize(
  env: Env,
  sessionId: string,
  host: string,
  token: string,
  request: Request,
  path: string,
  refuse: Refuse,
): Promise<Swap[] | Response> {
  try {
    const authorization = await threadStub(env, sessionId).authorizeNetwork(token);

    if (!authorization.ok) {
      return authorization.reason === 'unavailable'
        ? refuse(503, UNCHECKED)
        : refuse(401, 'Network token is invalid or expired, or its sandbox is not running');
    }

    if (GITHUB_API_HOSTS.includes(host)) return await githubSwaps(env, request, path, authorization.baseRepo, refuse);

    const swaps = authorization.environment
      ? await credentialsStub(env).networkSwaps(authorization.environment, host)
      : null;

    return swaps ?? refuse(403, 'No network secret allows this host');
  } catch {
    return refuse(503, UNCHECKED);
  }
}

async function forwardWebSocket(target: string, headers: Headers, swaps: Swap[]): Promise<Response> {
  // Manual, as below: a redirect is not a WebSocket, so it is refused rather than followed with the key.
  const reply = await fetch(target, { headers, redirect: 'manual' }).catch(() => undefined);

  if (!reply?.webSocket) return text(502, 'Upstream refused the WebSocket');
  // The client rejects the upgrade unless it sees the subprotocol the upstream chose.
  const protocol = reply.headers.get('sec-websocket-protocol');
  const replied = protocol ? { 'Sec-WebSocket-Protocol': redacted(protocol, swaps) } : undefined;

  return new Response(null, { status: 101, webSocket: reply.webSocket, headers: replied });
}

async function forwardHttp(
  request: Request,
  target: string,
  headers: Headers,
  swaps: Swap[],
  nonce: string,
): Promise<Response> {
  let upstream: Response;

  try {
    // Never retried: the request may have reached the upstream.
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    });
  } catch {
    return refusal(nonce)(502, 'Upstream unreachable');
  }

  // A redirect is relayed, never followed: the client follows `Location` holding only the placeholder, and
  // `replyHeaders` has taken the value out of it.
  const replied = replyHeaders(upstream, swaps);

  if (request.method === 'HEAD' || BODILESS.has(upstream.status)) {
    await upstream.body?.cancel();

    return new Response(null, { status: upstream.status, headers: replied });
  }

  // An empty body still ends with the trailer, or the daemon would reset the connection.
  const body = upstream.body ?? new Blob([]).stream();

  return new Response(withTrailer(body, nonce), { status: upstream.status, headers: replied });
}

export function networkProxyRoutes(app: Hono<{ Bindings: Env }>) {
  app.all('/net/*', async (c) => {
    const request = c.req.raw;
    const url = new URL(request.url);
    const [, sessionId, host, path] = PATH.exec(url.pathname) ?? [];

    const websocket = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const nonce = request.headers.get(NONCE_HEADER) ?? '';
    // A refusal on the HTTP path is trailed whenever the request sent a valid nonce, so the sandbox's client reads its
    // reason. Without one the daemon has nothing to check a trailer against, and drops the connection.
    const trailed = !websocket && NONCE.test(nonce);
    const refuse = trailed ? refusal(nonce) : text;

    // GitHub's API hosts are the platform's own route; a network secret may never name them, so `Hostname` refuses them.
    if (!sessionId || !host || !(GITHUB_API_HOSTS.includes(host) || Hostname.safeParse(host).success))
      return refuse(404, 'Not found');

    if (!websocket && !trailed) return text(400, 'Missing or invalid nonce');
    const token = request.headers.get(TOKEN_HEADER);

    if (!token) return refuse(401, 'Missing network token');
    const swaps = await authorize(c.env, sessionId, host, token, request, path ?? '/', refuse);

    if (swaps instanceof Response) return swaps;
    const target = `https://${host}${path ?? '/'}${url.search}`;
    const headers = upstreamHeaders(request, swaps, websocket);

    if (websocket) return forwardWebSocket(target, headers, swaps);
    const reply = await forwardHttp(request, target, headers, swaps, nonce);
    const device = deviceSeen(host, request.method, path ?? '/', reply.status);

    // The Device panel's only source. A note that fails is lost until the CLI's next action; the request is not.
    if (device)
      await threadStub(c.env, sessionId)
        .noteDevice(device)
        .catch(() => undefined);

    return reply;
  });
}
