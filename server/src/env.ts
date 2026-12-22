/**
 * Path: server/src/env.ts
 * Used by: server/src/{credentials,github,index,services}.ts, server/src/git/clone.ts, server/src/prompts/index.ts, server/src/sandbox/{background,command-records,host,remote,sync}.ts, server/src/sessions/{attachments,catalog,create,deletion,file-deletes,keep-alive,routes,summary,thread,title,workspace-lifecycle,workspace-ready}.ts, server/src/tools/{environment,secret-requests}.ts, server/src/workspaces/{docker,e2b,index,settings}.ts.
 * Purpose: The server's settings, read from the process environment once at startup, where a missing or malformed one stops it.
 */

import { z } from 'zod';

import { MasterKey } from './db/vault.ts';

const required = z.string().min(1);

const optional = z.string().optional();

const Env = z.object({
  // Where state.db, the sessions' own databases and the image attachments are kept.
  DATA_DIR: required,
  // Encrypts every stored key and secret (db/vault.ts). Losing it means entering them all again.
  MASTER_KEY: MasterKey,
  // The https address clients reach the server at. GitHub's sign-in callback is under it.
  APP_URL: z.url().transform((url) => url.replace(/\/$/, '')),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8787),
  // Only the GitHub account with this ID may sign in.
  GITHUB_ALLOWED_USER_ID: required,
  // The GitHub App: OAuth sign-in (client ID and secret) and installation tokens (client ID and PKCS#8 private key).
  GITHUB_APP_CLIENT_ID: required,
  GITHUB_APP_CLIENT_SECRET: required,
  GITHUB_APP_PRIVATE_KEY: required,
  // `docker` is the test double inside `bun run test`; everything else runs on E2B.
  WORKSPACE_BACKEND: z.enum(['docker', 'e2b']).default('e2b'),
  // Comma-separated E2B template names sessions may request.
  WORKSPACE_TEMPLATES: required,
  // The default model for a session that names none; one of MODEL_IDS. It runs at DEFAULT_EFFORT.
  MODEL_ID: z.string().default('claude-opus-5-6'),
  // Each provider's key while no client has set one (credentials.ts).
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  OPENAI_API_KEY: optional,
  E2B_API_KEY: optional,
  DOCKER_SANDBOX_URL: optional,
  DOCKER_SANDBOX_TOKEN: optional,
  // Enables the web_search and web_fetch tools; never enters a sandbox.
  FIRECRAWL_API_KEY: optional,
  // Optional numbers, read with their production defaults through workspaces/settings.ts; tests shorten the timings.
  MAX_SANDBOXES: optional,
  SANDBOX_DELETE_AFTER_DAYS: optional,
  KEEPALIVE_INTERVAL_SECONDS: optional,
  SANDBOX_STATE_CACHE_MS: optional,
  COMMAND_SILENCE_MS: optional,
  COMMAND_STOP_MS: optional,
  COMMAND_RECONCILE_MS: optional,
  BACKGROUND_CONFIRM_MS: optional,
  BACKGROUND_START_WAIT_MS: optional,
  SIGN_IN_CODE_TTL_SECONDS: optional,
  DELIVERY_INTERVAL_MS: optional,
  SSE_HEARTBEAT_MS: optional,
  TITLE_TIMEOUT_MS: optional,
  ARCHIVE_RETENTION_DAYS: optional,
  SESSION_DELETE_RETRY_SECONDS: optional,
});

export type Env = z.output<typeof Env>;

/** Reads the settings; a blank one counts as unset. Throws with the names of the bad ones, never their values. */
export function readEnv(source: Readonly<Record<string, string | undefined>>): Env {
  const parsed = Env.safeParse(Object.fromEntries(Object.entries(source).filter(([, value]) => value?.trim())));

  if (parsed.success) return parsed.data;
  const names = new Set(parsed.error.issues.map((issue) => String(issue.path[0])));

  throw new Error(`Missing or malformed settings: ${[...names].join(', ')}`);
}
