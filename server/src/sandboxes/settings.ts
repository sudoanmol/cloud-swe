import type { Env } from '../env.ts';
import type { WorkspaceProvider } from './store.ts';

/**
 * After a run ends, the sandbox stops this long later. At E2B that is soon, so that a finished session frees its slot. Our
 * own server puts a sandbox to sleep sooner when it needs the memory, so until then it may as well be awake.
 */
export const IDLE_TTL_SECONDS = { docker: 600, e2b: 600, vm: 3600 };

/**
 * The same for the sandbox of a subagent that has reported, from where its parent takes the commits. Our own server first
 * lets the time end that the run had asked for (`active`).
 */
const SPENT_TTL_SECONDS = 60;

/** How long a sandbox nobody uses is kept at our own server, which deletes one sooner only when its disk is nearly full. */
const KEEP_DAYS = 30;

export function sandboxTtls(
  { KEEPALIVE_INTERVAL_SECONDS }: Pick<Env, 'KEEPALIVE_INTERVAL_SECONDS'>,
  provider: WorkspaceProvider,
) {
  // Three missed renewals before the provider stops a sandbox whose run is still going.
  const active = Math.ceil(KEEPALIVE_INTERVAL_SECONDS * 3);
  const idle = IDLE_TTL_SECONDS[provider];

  // At our own server the two are apart: being idle never ends the time a run asked for.
  return {
    active,
    idle: provider === 'vm' ? idle : Math.min(idle, active),
    spent: Math.min(SPENT_TTL_SECONDS, active),
  };
}

export const deleteAfterMs = (
  { SANDBOX_DELETE_AFTER_DAYS }: Pick<Env, 'SANDBOX_DELETE_AFTER_DAYS'>,
  provider: WorkspaceProvider,
) => (provider === 'vm' ? KEEP_DAYS : SANDBOX_DELETE_AFTER_DAYS) * 86_400_000;
