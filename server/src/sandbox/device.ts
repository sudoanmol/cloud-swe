/**
 * Path: server/src/sandbox/device.ts
 * Used by: server/src/sandbox/network-proxy.ts, server/src/sessions/thread.ts.
 * Purpose: The Revyl device a session's agent drives: the network proxy notes its ID from the path of a request it forwards, and the app's device read asks Revyl for its state and screen stream.
 */

import { type Device, DeviceStream } from '@cloud-swe/protocol/device';
import { StoredDevice } from '@cloud-swe/protocol/storage';
import { z } from 'zod';

import { credentialsStub, type Env } from '../env.ts';
import { failure, type Result, success } from '../errors.ts';
import { readParsed } from '../storage.ts';
import { readSession, requireSession } from '../thread-store.ts';
import { type TimingEnv, timingSettings } from '../workspaces/settings.ts';

const HOST = 'backend.revyl.ai';
const SESSIONS = '/api/v1/execution/device-sessions/';
const KEY = 'device';

// Revyl's CLI reads this path when it starts a device and again before each action on it (seen in v0.3.80, 2026-12-20).
const DETAIL = new RegExp(`^${SESSIONS}([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`);

// A session in one of these never runs again. `queued` and `starting` may still; `running` is the only live one.
const ENDED = new Set(['stopping', 'completed', 'cancelled', 'failed', 'timeout']);

/** The fields read from Revyl's device session; it sends many more. */
const Detail = z.object({
  status: z.string(),
  whep_url: z.string().nullish(),
  device_model: z.string().nullish(),
});

/**
 * The device session a forwarded request names, when Revyl answered it: the sandbox's own traffic says which device
 * is this session's, however the agent ran the command. Only the path is read, never a header or a body.
 */
export function deviceSeen(host: string, method: string, path: string, status: number): string | undefined {
  return host === HOST && method === 'GET' && status === 200 ? DETAIL.exec(path)?.[1] : undefined;
}

type Storage = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;

/** Keeps the newest device seen. Written only when it changes, since the CLI names the same one before every action. */
export async function noteDevice(storage: Storage, revylSession: string): Promise<void> {
  // A request forwarded just before the session was deleted: nothing is left to note it on.
  if (!(await readSession(storage))) return;
  const known = await readParsed(storage, KEY, StoredDevice);

  if (known?.revylSession !== revylSession) await storage.put(KEY, StoredDevice.parse({ revylSession }));
}

/** Drops the note of a device that ended, unless a newer one was noted while Revyl was asked. */
async function forget(storage: Storage, revylSession: string): Promise<Result<Device>> {
  const known = await readParsed(storage, KEY, StoredDevice);

  if (known?.revylSession === revylSession) await storage.delete(KEY);

  return success({ state: 'off' });
}

/**
 * The key the session's environment holds for Revyl, as the sandbox's own requests are given it. This is the one place
 * the platform uses a network secret itself: for a read of the host the secret names, whose answer carries no key.
 */
async function revylKey(env: Pick<Env, 'CREDENTIALS'>, environment: string | null): Promise<string | undefined> {
  const swaps = environment ? await credentialsStub(env).networkSwaps(environment, HOST) : null;

  return swaps?.find((swap) => swap.header.toLowerCase() === 'authorization')?.value;
}

/**
 * What the Device panel shows: the noted device as Revyl describes it now. Nothing here wakes the sandbox or is
 * logged, and Revyl's own words never leave: a session Revyl no longer knows, or one that ended, is `off` and its
 * note is dropped; a Revyl that can't be read is `device_unreachable`, so the app never shows a guess.
 */
export async function readDevice(host: {
  env: Pick<Env, 'CREDENTIALS'> & TimingEnv;
  storage: Storage;
}): Promise<Result<Device>> {
  const noted = await readParsed(host.storage, KEY, StoredDevice);

  if (!noted) return success({ state: 'off' });
  const { environment } = await requireSession(host.storage);
  const key = await revylKey(host.env, environment);

  // The key was removed from the environment after the device started: nothing can be asked, and nothing is live to us.
  if (!key) return success({ state: 'off' });

  const reply = await fetch(`https://${HOST}${SESSIONS}${noted.revylSession}`, {
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    // Never followed: a redirect would carry the key to another host.
    redirect: 'manual',
    signal: AbortSignal.timeout(timingSettings(host.env).deviceReadMs),
  }).catch(() => undefined);

  if (reply?.status === 404) {
    await reply.body?.cancel();

    return forget(host.storage, noted.revylSession);
  }

  const detail = reply?.ok ? Detail.safeParse(await reply.json().catch(() => null)) : undefined;

  if (!detail?.success) {
    if (reply && !reply.bodyUsed) await reply.body?.cancel();

    return failure('device_unreachable');
  }

  if (ENDED.has(detail.data.status)) return forget(host.storage, noted.revylSession);
  const stream = DeviceStream.safeParse({ protocol: 'whep', url: detail.data.whep_url });

  if (detail.data.status !== 'running' || !stream.success) return success({ state: 'off' });

  return success({ state: 'live', stream: stream.data, model: detail.data.device_model?.slice(0, 100) || null });
}
