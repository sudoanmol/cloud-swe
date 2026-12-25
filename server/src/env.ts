import { createPrivateKey } from 'node:crypto';

import { ARCHIVE_RETENTION_DAYS, MODEL_IDS, TemplateName } from '@cloud-swe/protocol';
import { z } from 'zod';

import { MasterKey } from './db/vault.ts';

const required = z.string().min(1);
const optional = z.string().optional();
const positive = (fallback: number) => z.coerce.number().positive().default(fallback);

/** Whether clients reach the server over https, or on this machine alone, as in local dev. */
function isSafeAddress(address: string): boolean {
  const { protocol, hostname } = new URL(address);

  return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname));
}

function isPrivateKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).type === 'private';
  } catch {
    return false;
  }
}

const Env = z.object({
  // Where state.db, the image attachments and the owner's skills are kept.
  DATA_DIR: required,
  // Encrypts every stored key and secret (db/vault.ts). Losing it means entering them all again.
  MASTER_KEY: MasterKey,
  // The https address clients reach the server at, or http on localhost. GitHub's sign-in callback is under it.
  APP_URL: z
    .url()
    .refine(isSafeAddress)
    .transform((url) => url.replace(/\/$/, '')),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8787),
  // Only the GitHub account with this ID may sign in.
  GITHUB_ALLOWED_USER_ID: required,
  // The GitHub App: OAuth sign-in (client ID and secret) and installation tokens (client ID and PKCS#8 private key).
  GITHUB_APP_CLIENT_ID: required,
  GITHUB_APP_CLIENT_SECRET: required,
  GITHUB_APP_PRIVATE_KEY: z.string().refine(isPrivateKey),
  // `docker` is the test double inside `bun run test`, `e2b` is E2B, `vm` is a server of our own (sandbox-host/), and
  // `boat` is Boat (sandboxes/boat.ts).
  WORKSPACE_BACKEND: z.enum(['docker', 'e2b', 'vm', 'boat']).default('e2b'),
  // Comma-separated E2B template names sessions may request.
  WORKSPACE_TEMPLATES: z
    .string()
    .transform((names) => names.split(',').map((name) => name.trim()))
    .pipe(z.tuple([TemplateName], TemplateName)),
  // The default model for a session that names none. It runs at DEFAULT_EFFORT.
  MODEL_ID: z.enum(Object.values(MODEL_IDS).flat()).default('claude-opus-5-6'),
  // Each provider's key while no client has set one (account/credentials.ts).
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  OPENAI_API_KEY: optional,
  E2B_API_KEY: optional,
  DOCKER_SANDBOX_URL: optional,
  DOCKER_SANDBOX_TOKEN: optional,
  // Our own sandbox server: its https address on the tailnet, and its API token.
  SANDBOX_HOST_URL: z.url().refine(isSafeAddress).optional(),
  SANDBOX_HOST_TOKEN: optional,
  // The key of its data disk, only for tests. Otherwise it is made from MASTER_KEY.
  SANDBOX_HOST_DISK_KEY: optional,
  // Boat's key, the saved snapshot that its sandboxes start from (scripts/boat-snapshot.ts), and how long one stays awake
  // after its last use.
  BOAT_API_KEY: optional,
  BOAT_SNAPSHOT: z.string().default('cloud-swe'),
  // Never shorter than what a run asks for each time (sandboxes/settings.ts).
  BOAT_IDLE_MINUTES: positive(15).refine((minutes) => minutes >= 6, 'must be 6 or more'),
  // Where the service answers that holds the tunnels to sandboxes at Boat (deploy/cloud-swe-tunnels.service).
  TUNNELS_SOCKET: z.string().default('/run/cloud-swe-tunnels/api.sock'),
  // Enables the web_search and web_fetch tools; never enters a sandbox.
  FIRECRAWL_API_KEY: optional,
  // Running sandboxes allowed at once.
  MAX_SANDBOXES: z.coerce.number().int().positive().default(4),
  // A sandbox is deleted after this long without activity, and an archived session this long after it was archived.
  SANDBOX_DELETE_AFTER_DAYS: positive(7),
  ARCHIVE_RETENTION_DAYS: positive(ARCHIVE_RETENTION_DAYS),
  // How often an active run renews its sandbox's deadline (sandboxes/settings.ts).
  KEEPALIVE_INTERVAL_SECONDS: positive(120),
  // Timings only tests change, to avoid waiting on real clocks.
  SANDBOX_STATE_CACHE_MS: positive(15_000),
  // How long a sandbox may take to turn up at the provider when its create got no clear answer (sandboxes/provision.ts).
  SANDBOX_LANDING_MS: positive(5_000),
  // How often the first chat in line asks for a sandbox again, unless the provider says when, and how long any waits: for
  // memory on our own server, and for Boat (sandboxes/room.ts), whose key of a create is good for 24 hours. A provider
  // that doesn't answer is asked for the shorter time (`SILENT`). A sandbox at Boat that got two starts and didn't come
  // up is left alone for `BOAT_REST_MS`, and for longer after each further start.
  ROOM_RETRY_MS: positive(3_000),
  ROOM_WAIT_MS: positive(600_000),
  ROOM_SILENT_MS: positive(60_000),
  BOAT_WAIT_MS: positive(23 * 3_600_000),
  BOAT_SILENT_MS: positive(600_000),
  BOAT_REST_MS: positive(300_000),
  COMMAND_SILENCE_MS: positive(15_000),
  COMMAND_STOP_MS: positive(5_000),
  COMMAND_RECONCILE_MS: positive(5_000),
  COMMAND_CONFIRM_MS: positive(2_000),
  // How long an MCP server may take to connect, or to list its tools, and how long one of its tools may run.
  MCP_CONNECT_MS: positive(10_000),
  MCP_CALL_MS: positive(120_000),
  BACKGROUND_START_WAIT_MS: positive(5_000),
  // How often an agent is told that a command it waits for still runs.
  COMMAND_REMIND_MS: positive(1_800_000),
  SIGN_IN_CODE_TTL_SECONDS: positive(60),
  DELIVERY_INTERVAL_MS: positive(15_000),
  SSE_HEARTBEAT_MS: positive(15_000),
  // How long a session waits for a model's title before it keeps the provisional one.
  TITLE_TIMEOUT_MS: positive(30_000),
  // Whether the agent may write scripts that call its tools (tools/codemode.ts).
  AGENT_SCRIPTS: z.stringbool().default(false),
  // How long a script of the agent's may compute in all (tools/script-sandbox.ts); waiting on its tools doesn't count.
  SCRIPT_COMPUTE_MS: positive(30_000),
  // Where traces go (telemetry.ts); none are made without it. OpenTelemetry reads it from the environment itself, and
  // the headers, which hold the service's key: `name=value,name=value`, percent-encoded.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: optional,
  OTEL_SERVICE_NAME: z.string().default('cloud-swe-server'),
  // Whether traces hold messages, answers and tool output, with secrets taken out, or only numbers.
  OTEL_CAPTURE_CONTENT: z.stringbool().default(true),
  // The benchmark task a server runs, and the name of what is being compared (scripts/eval.ts).
  EVAL_TASK_ID: optional,
  EVAL_VARIANT: optional,
});

export type Env = z.output<typeof Env>;

/** Every name the server reads. */
export const SETTINGS = Object.keys(Env.shape);

/** Reads the settings; a blank one counts as unset. Throws with the names of the bad ones, never their values. */
export function readEnv(source: Readonly<Record<string, string | undefined>>): Env {
  const parsed = Env.safeParse(Object.fromEntries(Object.entries(source).filter(([, value]) => value?.trim())));

  if (parsed.success) return parsed.data;
  const names = new Set(parsed.error.issues.map((issue) => String(issue.path[0])));

  throw new Error(`Missing or malformed settings: ${[...names].join(', ')}`);
}
