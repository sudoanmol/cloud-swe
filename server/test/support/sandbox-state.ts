import { setTimeout } from 'node:timers/promises';

import { connect, disconnect } from './sandbox-network.ts';

// Lifecycle of the Docker test double, as at our own sandbox server: a deadline that ignores activity, stop freezes processes
// and keeps the disk, resume answers once they go on, after a short `starting` phase, and only ever raises a running deadline,
// delete is final.
const DEFAULT_TTL_SECONDS = 3600;
const RESUME_MS = 100;

type Box = {
  state: 'running' | 'starting' | 'stopped';
  deadline: number;
  ttl: number;
  pids: Set<number>;
  installationId: string | undefined;
  startedAt: number;
  /** The last start, which a resume waits for. */
  up: Promise<void> | undefined;
};

const boxes = new Map<string, Box>();

export function create(id: string, installationId: string | undefined, internet: string | undefined) {
  if (!boxes.has(id)) {
    connect(id, internet);
    boxes.set(id, {
      state: 'running',
      deadline: Date.now() + DEFAULT_TTL_SECONDS * 1000,
      ttl: DEFAULT_TTL_SECONDS,
      pids: new Set(),
      installationId,
      startedAt: Date.now(),
      up: undefined,
    });
  }
}

/** The boxes one installation created. */
export function list(installationId: string) {
  return [...boxes].flatMap(([sandboxId, box]) =>
    box.installationId === installationId ? [{ sandboxId, installationId, startedAt: box.startedAt }] : [],
  );
}

/** `null` once deleted. */
export function stateOf(id: string) {
  return boxes.get(id)?.state ?? null;
}

export function track(id: string, pid: number | undefined) {
  if (pid !== undefined) boxes.get(id)?.pids.add(pid);
}

function signal(box: Box, name: NodeJS.Signals) {
  for (const pid of box.pids) {
    try {
      process.kill(-pid, name);
    } catch {
      box.pids.delete(pid);
    }
  }
}

/** A pause: processes freeze where they are and the disk stays. */
export function stop(id: string) {
  const box = boxes.get(id);

  if (!box || box.state === 'stopped') return;
  box.state = 'stopped';
  signal(box, 'SIGSTOP');
}

/** Sets the deadline to now + ttl. */
export function renew(id: string, ttlSeconds: number) {
  const box = boxes.get(id);

  if (!box) return;
  box.ttl = ttlSeconds;
  box.deadline = Date.now() + ttlSeconds * 1000;
}

/** Continues a paused sandbox, and on a running one only raises the deadline. Resolves once a sandbox that starts is up. */
export async function resume(id: string, ttlSeconds: number | undefined) {
  const box = boxes.get(id);

  if (!box) return;
  const ttl = ttlSeconds ?? box.ttl;

  if (box.state !== 'stopped') {
    if (Date.now() + ttl * 1000 > box.deadline) renew(id, ttl);
    await box.up;

    return;
  }

  box.state = 'starting';
  renew(id, ttl);
  box.up = setTimeout(RESUME_MS).then(() => {
    if (box.state !== 'starting') return;
    box.state = 'running';
    signal(box, 'SIGCONT');
  });
  await box.up;
}

export function remove(id: string) {
  const box = boxes.get(id);

  if (!box) return;
  signal(box, 'SIGKILL');
  disconnect(id);
  boxes.delete(id);
}

// A sandbox pauses when its deadline passes, even mid-command.
setInterval(() => {
  for (const [id, box] of boxes) if (box.state !== 'stopped' && Date.now() > box.deadline) stop(id);
}, 200).unref();
