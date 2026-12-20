/**
 * Path: server/src/workspaces/settings.ts
 * Used by: server/src/auth.ts, server/src/git/proxy.ts, server/src/sandbox/{background,command-lifecycle,command-records,device}.ts, server/src/sessions/{create,keep-alive,sandbox-reads,thread,title,workspace-lifecycle,workspace-ready}.ts, server/src/workspaces/e2b.ts.
 * Purpose: The optional lifecycle and timing numbers from the environment, parsed once with their production defaults.
 */

import { SIGN_IN_CODE_TTL_SECONDS } from '@cloud-swe/protocol/credentials';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { apiError } from '../errors.ts';

/** After a run ends, the provider stops the sandbox this long later, so a finished session frees its slot quickly. */
export const IDLE_TTL_SECONDS = 600;

const Settings = z.object({
  MAX_SANDBOXES: z.coerce.number().int().positive().default(4),
  SANDBOX_DELETE_AFTER_DAYS: z.coerce.number().positive().default(7),
  KEEPALIVE_INTERVAL_SECONDS: z.coerce.number().positive().default(120),
});

export function workspaceSettings(env: Pick<Env, keyof z.input<typeof Settings>>) {
  const settings = Settings.parse(env);

  // Three missed renewals before the provider stops a sandbox whose run is still going.
  const ttlSeconds = Math.ceil(settings.KEEPALIVE_INTERVAL_SECONDS * 3);

  return {
    maxSandboxes: settings.MAX_SANDBOXES,
    deleteAfterMs: settings.SANDBOX_DELETE_AFTER_DAYS * 86_400_000,
    keepAliveMs: settings.KEEPALIVE_INTERVAL_SECONDS * 1000,
    ttlSeconds,
    // Set when a run ends, never longer than a running one's, so a finished session frees its slot sooner.
    idleTtlSeconds: Math.min(IDLE_TTL_SECONDS, ttlSeconds),
  };
}

const DEFAULT_GIT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

const DelayList = z
  .string()
  .optional()
  .transform((raw, ctx): readonly number[] => {
    if (raw === undefined) return DEFAULT_GIT_RETRY_DELAYS_MS;

    const parts = raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map(Number);

    if (parts.length === 0 || parts.some((ms) => !Number.isInteger(ms) || ms <= 0)) {
      ctx.addIssue({ code: 'custom', message: 'GIT_RETRY_DELAYS_MS must be comma-separated positive integers' });

      return z.NEVER;
    }

    return parts;
  });

const positiveMs = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const Timing = z.object({
  SANDBOX_STATE_CACHE_MS: positiveMs(15_000),
  COMMAND_SILENCE_MS: positiveMs(15_000),
  COMMAND_STOP_MS: positiveMs(5_000),
  COMMAND_RECONCILE_MS: positiveMs(5_000),
  BACKGROUND_CONFIRM_MS: positiveMs(2_000),
  BACKGROUND_START_WAIT_MS: positiveMs(5_000),
  GIT_RETRY_DELAYS_MS: DelayList,
  SIGN_IN_CODE_TTL_SECONDS: z.coerce.number().positive().default(SIGN_IN_CODE_TTL_SECONDS),
  DELIVERY_INTERVAL_MS: positiveMs(15_000),
  SSE_HEARTBEAT_MS: positiveMs(15_000),
  TITLE_TIMEOUT_MS: positiveMs(30_000),
  DEVICE_READ_MS: positiveMs(5_000),
});

export type TimingEnv = Pick<Env, keyof z.input<typeof Timing>>;

/** Production timing defaults; tests pass short values via bindings to avoid waiting on real clocks. */
export function timingSettings(env: TimingEnv) {
  const settings = Timing.parse(env);

  return {
    sandboxStateCacheMs: settings.SANDBOX_STATE_CACHE_MS,
    commandSilenceMs: settings.COMMAND_SILENCE_MS,
    commandStopMs: settings.COMMAND_STOP_MS,
    commandReconcileMs: settings.COMMAND_RECONCILE_MS,
    backgroundConfirmMs: settings.BACKGROUND_CONFIRM_MS,
    backgroundStartWaitMs: settings.BACKGROUND_START_WAIT_MS,
    gitRetryDelaysMs: settings.GIT_RETRY_DELAYS_MS,
    signInCodeTtlSeconds: settings.SIGN_IN_CODE_TTL_SECONDS,
    deliveryIntervalMs: settings.DELIVERY_INTERVAL_MS,
    sseHeartbeatMs: settings.SSE_HEARTBEAT_MS,
    // How long a session waits for a model's title before it keeps the provisional one.
    titleTimeoutMs: settings.TITLE_TIMEOUT_MS,
    // How long the app's device read waits for the device's provider.
    deviceReadMs: settings.DEVICE_READ_MS,
  };
}

export const sandboxLimitParams = (env: Pick<Env, 'MAX_SANDBOXES'>) => ({ limit: workspaceSettings(env).maxSandboxes });

/** The 409 for a session creation or message that needs a sandbox slot while MAX_SANDBOXES are running. */
export const sandboxLimitError = (env: Pick<Env, 'MAX_SANDBOXES'>) =>
  apiError('sandbox_limit_reached', sandboxLimitParams(env));
