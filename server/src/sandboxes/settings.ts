import type { Env } from '../env.ts';
import { hasOwnLimits, type WorkspaceProvider } from './store.ts';

/**
 * After a run ends, the sandbox stops this long later. At E2B that is soon, so that a finished session frees its slot. Our
 * own server puts a sandbox to sleep sooner when it needs the memory, so until then it may as well be awake.
 */
export const IDLE_TTL_SECONDS = { docker: 600, e2b: 600, vm: 3600 };

/** The same at Boat, where every start counts towards a limit, and every hour awake towards the plan. */
export const boatIdleSeconds = ({ BOAT_IDLE_MINUTES }: Pick<Env, 'BOAT_IDLE_MINUTES'>) =>
  Math.round(BOAT_IDLE_MINUTES * 60);

/**
 * The same for the sandbox of a subagent that has reported, from where its parent takes the commits. Our own server first
 * lets the time end that the run had asked for (`active`).
 */
const SPENT_TTL_SECONDS = 60;

/**
 * How long a sandbox nobody uses is kept. Our own server deletes them itself too (`sandbox-host/host/clean.go`), and Boat
 * keeps the files of one that sleeps for 14 days at least.
 */
const KEEP_DAYS = { vm: 30, boat: 14 };

/** While Boat has no machines, one that sleeps would not wake. So those awake stay awake this long. */
export const OUTAGE_TTL_SECONDS = 7200;

export function sandboxTtls(
  env: Pick<Env, 'KEEPALIVE_INTERVAL_SECONDS' | 'BOAT_IDLE_MINUTES'>,
  provider: WorkspaceProvider,
) {
  const idle = provider === 'boat' ? boatIdleSeconds(env) : IDLE_TTL_SECONDS[provider];
  // Three missed renewals before the provider stops a sandbox whose run is still going. At Boat a stop ends its programs,
  // so there it has at least the time that it gets after the run anyway.
  const active = Math.max(Math.ceil(env.KEEPALIVE_INTERVAL_SECONDS * 3), provider === 'boat' ? idle : 0);

  // At our own server the two are apart: being idle never ends the time a run asked for.
  return {
    active,
    idle: hasOwnLimits(provider) ? idle : Math.min(idle, active),
    spent: Math.min(SPENT_TTL_SECONDS, active),
  };
}

export const deleteAfterMs = (
  { SANDBOX_DELETE_AFTER_DAYS }: Pick<Env, 'SANDBOX_DELETE_AFTER_DAYS'>,
  provider: WorkspaceProvider,
) => (provider === 'vm' || provider === 'boat' ? KEEP_DAYS[provider] : SANDBOX_DELETE_AFTER_DAYS) * 86_400_000;
