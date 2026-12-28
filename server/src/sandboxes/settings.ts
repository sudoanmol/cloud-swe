import type { Env } from '../env.ts';
import { providerPolicy } from './index.ts';
import type { WorkspaceProvider } from './store.ts';

/**
 * The idle deadline for the sandbox of a subagent that has reported, from where its parent takes the commits.
 */
const SPENT_TTL_SECONDS = 60;

/** While a provider has no machines, one that sleeps would not wake. So those awake stay awake this long. */
export const OUTAGE_TTL_SECONDS = 7200;

export function sandboxTtls(
  env: Pick<Env, 'KEEPALIVE_INTERVAL_SECONDS' | 'SANDBOX_IDLE_MINUTES'>,
  provider: WorkspaceProvider,
) {
  const policy = providerPolicy(provider);
  const idle = policy.idleSeconds(env);
  // Three missed renewals before the provider stops a sandbox whose run is still going. Where a stop ends running
  // programs, active runs keep at least the idle deadline.
  const active = Math.max(Math.ceil(env.KEEPALIVE_INTERVAL_SECONDS * 3), policy.activeFloorIdle ? idle : 0);

  return { active, idle, spent: Math.min(SPENT_TTL_SECONDS, active) };
}

export const deleteAfterMs = (provider: WorkspaceProvider) => providerPolicy(provider).keepDays * 86_400_000;
