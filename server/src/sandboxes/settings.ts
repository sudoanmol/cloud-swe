import type { Env } from '../env.ts';

/** After a run ends, the provider stops the sandbox this long later, so a finished session frees its slot quickly. */
export const IDLE_TTL_SECONDS = 600;

export function sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS }: Pick<Env, 'KEEPALIVE_INTERVAL_SECONDS'>) {
  // Three missed renewals before the provider stops a sandbox whose run is still going.
  const active = Math.ceil(KEEPALIVE_INTERVAL_SECONDS * 3);

  return { active, idle: Math.min(IDLE_TTL_SECONDS, active) };
}
