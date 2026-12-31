// The service on this machine that holds the tunnels to sandboxes in the cloud (tunnels/host/tunnels.go).

import { z } from 'zod';

import { WorkspaceError } from './errors.ts';
import type { Method } from './guest.ts';
import type { HostHeaders, ProviderKeys } from './provider.ts';

type Socket = Pick<ProviderKeys, 'TUNNELS_SOCKET'>;

/**
 * Where a sandbox is reached, and the key it proves itself with: from its provider's API, never from the sandbox. Behind a
 * gateway of the provider's the address is one of the sandbox's own, and the gateway is what proves itself. Its token
 * lets anybody in, so it is a secret.
 */
export type Place =
  | { address: string; hostKey: string }
  | { address: string; gateway: { address: string; token: string; fingerprint: string } };

const Identity = z.object({ sshKey: z.string().min(1), certificate: z.string().min(1) });

/** One call to the service. */
export async function tunnels(env: Socket, method: Method, path: string, signal: AbortSignal, body?: object) {
  if (!env.TUNNELS_SOCKET) throw new WorkspaceError('configuration');

  return fetch(`http://tunnels/v1${path}`, {
    unix: env.TUNNELS_SOCKET,
    method,
    body: body instanceof Uint8Array || body === undefined ? body : JSON.stringify(body),
    signal,
    // Bun would cut a connection that is quiet for 5 minutes, as one that waits for a command's end is.
    timeout: false,
  });
}

/** What the service logs in with, and the certificate that a sandbox must know. */
export const readIdentity = async (env: Socket, signal: AbortSignal) =>
  Identity.parse(await (await tunnels(env, 'GET', '/identity', signal)).json());

/**
 * The headers of each sandbox, for the next time its tunnel is opened: the service forgets them when it restarts. After a
 * restart of this server none are known until it has given them all again (`hasHeaders`).
 */
export const headersOf = new Map<string, HostHeaders>();

/** Where the headers come from that a sandbox should have, for a tunnel that opens while they aren't known here. */
let wantedHeaders: (sandboxId: string) => Promise<HostHeaders> = async () => ({});
export const headersFrom = (source: typeof wantedHeaders) => void (wantedHeaders = source);

/** Starts reading a sandbox's headers ahead of `giveTunnel`, so that overlaps with logging in to the provider. */
export function preloadHeaders(sandboxId: string): Promise<HostHeaders> {
  const existing = headersOf.get(sandboxId);

  if (existing) return Promise.resolve(existing);
  const pending = wantedHeaders(sandboxId);
  // Avoid an unhandled rejection if opening the tunnel fails before `giveTunnel` awaits this.
  void pending.catch(() => undefined);

  return pending;
}

/** Opens the tunnel of a sandbox that is ready, each call within the time that `limit` gives it. */
export async function giveTunnel(
  env: Socket,
  sandboxId: string,
  place: Place,
  chat: string | undefined,
  limit: () => AbortSignal,
  preloaded?: Promise<HostHeaders>,
) {
  const wanted = headersOf.get(sandboxId) ?? (await (preloaded ?? wantedHeaders(sandboxId)));
  // Some may have been set meanwhile.
  let headers = headersOf.get(sandboxId) ?? wanted;

  const give = async (route: string, body: object) => {
    const response = await tunnels(env, 'PUT', `/sandboxes/${sandboxId}${route}`, limit(), body);
    if (!response.ok) throw new WorkspaceError('unavailable', response.status);
  };

  await give('', { ...place, chat, headers });
  // Set while it opened, when there was no tunnel yet to set them at, or while the last ones were on their way.
  for (let newer = headersOf.get(sandboxId); newer && newer !== headers; newer = headersOf.get(sandboxId)) {
    headers = newer;
    await give('/headers', { headers });
  }
}
