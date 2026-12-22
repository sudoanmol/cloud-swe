/**
 * Path: server/src/env.ts
 * Used by: server/src/{account,auth,credentials,environments,github,index}.ts, server/src/git/{access,clone,proxy}.ts, server/src/prompts/index.ts, server/src/sandbox/{background,command-records,egress,host,network-proxy,remote}.ts, server/src/sessions/{attachments,catalog,create,deletion,file-deletes,keep-alive,routes,summary,thread,title,workspace-lifecycle,workspace-ready}.ts, server/src/tools/{environment,secret-requests}.ts, server/src/workspaces/{docker,e2b,index,settings}.ts.
 * Purpose: The Worker bindings, and the one place Durable Object stubs are looked up, so a name decides whose data a call reaches in one place.
 */

import type { CodemodeSandbox } from './codemode.ts';
import type { Credentials } from './credentials.ts';
import type { Catalog } from './sessions/catalog.ts';
import type { SessionThread } from './sessions/thread.ts';

// The personal account's single name; per-user names must come from verified server identity.
const ACCOUNT = 'personal';

export interface Env {
  CODEMODE: DurableObjectNamespace<CodemodeSandbox>;
  CREDENTIALS: DurableObjectNamespace<Credentials>;
  CATALOG: DurableObjectNamespace<Catalog>;
  THREADS: DurableObjectNamespace<SessionThread>;
  // Image attachments' files, under `<sessionId>/<attachmentId>/`.
  ATTACHMENTS: R2Bucket;
  // ATTACHMENTS' public base URL (no trailing slash); the model fetches each model copy from it by its key.
  ATTACHMENTS_PUBLIC_URL?: string;
  // Signs sessions. Only the GitHub account with GITHUB_ALLOWED_USER_ID may sign in.
  BETTER_AUTH_SECRET?: string;
  GITHUB_ALLOWED_USER_ID?: string;
  // The GitHub App: OAuth sign-in (client ID and secret) and installation tokens (client ID and PKCS#8 private key).
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  // The sign-in token relay off Cloudflare (server/relay/github-token.ts): its https base URL and its key.
  GITHUB_TOKEN_RELAY_URL?: string;
  GITHUB_TOKEN_RELAY_KEY?: string;
  // `docker` is the test double inside `bun run test`; everything else runs on E2B.
  WORKSPACE_BACKEND: 'docker' | 'e2b';
  // Comma-separated E2B template names sessions may request.
  WORKSPACE_TEMPLATES: string;
  // Optional numbers, read through workspaces/settings.ts.
  MAX_SANDBOXES?: string;
  SANDBOX_DELETE_AFTER_DAYS?: string;
  KEEPALIVE_INTERVAL_SECONDS?: string;
  // Optional timing overrides (production defaults live in workspaces/settings.ts); tests shorten these.
  SANDBOX_STATE_CACHE_MS?: string;
  COMMAND_SILENCE_MS?: string;
  COMMAND_STOP_MS?: string;
  COMMAND_RECONCILE_MS?: string;
  BACKGROUND_CONFIRM_MS?: string;
  BACKGROUND_START_WAIT_MS?: string;
  GIT_RETRY_DELAYS_MS?: string;
  SIGN_IN_CODE_TTL_SECONDS?: string;
  DELIVERY_INTERVAL_MS?: string;
  SSE_HEARTBEAT_MS?: string;
  TITLE_TIMEOUT_MS?: string;
  // How often an attachment file R2 failed to delete is tried again, read in sessions/file-deletes.ts.
  FILE_CLEANUP_INTERVAL_SECONDS?: string;
  // Read through sessions/deletion.ts: days an archived session is kept, and seconds between deletion retries.
  ARCHIVE_RETENTION_DAYS?: string;
  SESSION_DELETE_RETRY_SECONDS?: string;
  DOCKER_SANDBOX_URL?: string;
  DOCKER_SANDBOX_TOKEN?: string;
  // Set when the Docker double runs as root, as E2B's control plane does. The plain double can't run the egress daemon.
  DOCKER_SANDBOX_ROOT?: string;
  E2B_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  // Enables the web_search and web_fetch tools; used in the Worker only.
  FIRECRAWL_API_KEY?: string;
  // Lets every session check iOS work on Revyl. A sandbox holds a placeholder for it (sandbox/egress.ts).
  REVYL_API_KEY?: string;
  // The Worker's public https base URL (no trailing slash). Sign-in callbacks and the sandboxes' Git proxy use it.
  PUBLIC_URL?: string;
  MODEL_ID: string;
}

/** PUBLIC_URL without a trailing slash. */
export function publicUrl(env: { PUBLIC_URL: string }): string;
export function publicUrl(env: Pick<Env, 'PUBLIC_URL'>): string | undefined;
export function publicUrl(env: Pick<Env, 'PUBLIC_URL'>) {
  return env.PUBLIC_URL?.replace(/\/$/, '');
}

export const catalogStub = (env: Pick<Env, 'CATALOG'>) => env.CATALOG.get(env.CATALOG.idFromName(ACCOUNT));

export const credentialsStub = (env: Pick<Env, 'CREDENTIALS'>) =>
  env.CREDENTIALS.get(env.CREDENTIALS.idFromName(ACCOUNT));

export const threadStub = (env: Pick<Env, 'THREADS'>, sessionId: string) =>
  env.THREADS.get(env.THREADS.idFromName(sessionId));
