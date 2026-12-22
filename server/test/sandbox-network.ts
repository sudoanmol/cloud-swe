/**
 * Path: server/test/sandbox-network.ts
 * Used by: server/test/{sandbox-internet,sandbox-state,sandbox-tools,sandbox}.ts.
 * Purpose: The Docker double's network, doing what E2B does outside a sandbox: a proxy that every command's HTTPS goes through, which answers for the host with a certificate the sandbox trusts, sets the headers the server gave that host, and passes the request on to the test's own internet or the real one.
 */

import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, type SecureContext, TLSSocket } from 'node:tls';

import type { HostHeaders } from '../src/workspaces/provider.ts';

/** Which host a request the double passes to a test's internet was for. */
export const INTERNET_HOST = 'x-internet-host';

type Network = { headers: HostHeaders; internet: string | undefined };

const networks = new Map<string, Network>();

const dir = join(tmpdir(), 'sandbox-network');
const file = (name: string) => join(dir, name);

const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });

const EC = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

const contexts = new Map<string, SecureContext>();

function certificateFor(host: string): SecureContext {
  const known = contexts.get(host);

  if (known) return known;
  const name = crypto.randomUUID();
  writeFileSync(file(`${name}.ext`), `subjectAltName=DNS:${host}`);
  openssl('req', ...EC, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', '/CN=sandbox');
  const signer = ['-CA', 'ca.crt', '-CAkey', 'ca.key', '-days', '2', '-extfile', `${name}.ext`];
  openssl('x509', '-req', '-in', `${name}.csr`, ...signer, '-out', `${name}.crt`);
  const made = createSecureContext({ key: readFileSync(file(`${name}.key`)), cert: readFileSync(file(`${name}.crt`)) });
  contexts.set(host, made);

  return made;
}

/** As E2B picks a rule: the exact host's, else the longest wildcard's. Never both. */
function headersFor(rules: HostHeaders, host: string) {
  const wildcards = Object.keys(rules).filter((rule) => rule.startsWith('*.') && host.endsWith(rule.slice(1)));
  const rule = host in rules ? host : wildcards.toSorted((a, b) => b.length - a.length)[0];

  return (rule && rules[rule]) || {};
}

function pass(network: Network, host: string, incoming: IncomingMessage, outgoing: ServerResponse) {
  const replaced = Object.fromEntries(
    Object.entries(headersFor(network.headers, host)).map(([name, value]) => [name.toLowerCase(), value]),
  );

  const headers = { ...incoming.headers, ...replaced };
  const { method, url: path = '/' } = incoming;

  const answer = (response: IncomingMessage) => {
    outgoing.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(outgoing);
    response.on('error', () => outgoing.destroy());
  };

  const upstream = network.internet
    ? httpRequest(new URL(path, network.internet), { method, headers: { ...headers, [INTERNET_HOST]: host } }, answer)
    : httpsRequest(new URL(path, `https://${host}`), { method, headers }, answer);

  upstream.on('error', () => outgoing.destroy());
  incoming.pipe(upstream);
}

// The requests inside a tunnel, once its TLS is taken off. Each socket knows its sandbox and host.
const tunnels = new WeakMap<object, { network: Network; host: string }>();

const inside = createServer((incoming, outgoing) => {
  const tunnel = tunnels.get(incoming.socket);

  if (tunnel) pass(tunnel.network, tunnel.host, incoming, outgoing);
  else outgoing.destroy();
});

const proxy = createServer((_request, response) => response.writeHead(405).end());

proxy.on('connect', (request, socket) => {
  const id = Buffer.from(request.headers['proxy-authorization']?.replace('Basic ', '') ?? '', 'base64').toString();
  const network = networks.get(id.split(':')[0] ?? '');
  const host = request.url?.replace(/:443$/, '');

  // The user name says which sandbox asks. Git sends it only once it is asked to.
  if (!network || !host)
    return void socket.end(
      'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nConnection: close\r\n\r\n',
    );
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  const secure = new TLSSocket(socket, { isServer: true, secureContext: certificateFor(host) });
  secure.on('error', () => socket.destroy());
  tunnels.set(secure, { network, host });
  inside.emit('connection', secure);
});

/** For the sandbox service alone: tests import its modules too, and an open server would keep their process alive. */
export async function startNetwork() {
  mkdirSync(dir, { recursive: true });
  openssl('req', '-x509', ...EC, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Sandbox double');
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
}

/** Connects a sandbox: to `internet`, a test's own server, or to the real one. */
export function connect(id: string, internet: string | undefined) {
  networks.set(id, { headers: {}, internet });
}

export function setHeaders(id: string, headers: HostHeaders) {
  const network = networks.get(id);

  if (network) network.headers = headers;
}

export const disconnect = (id: string) => networks.delete(id);

/** What a command needs to reach its sandbox's network and trust it, as E2B's template sets it up. */
export function networkEnv(id: string) {
  // SAFETY: a server listening on a TCP port has an AddressInfo.
  const { port } = proxy.address() as AddressInfo;
  const ca = file('ca.crt');

  return {
    HTTPS_PROXY: `http://${id}:x@127.0.0.1:${port}`,
    NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: ca,
    SSL_CERT_FILE: ca,
    CURL_CA_BUNDLE: ca,
    GIT_SSL_CAINFO: ca,
  };
}
