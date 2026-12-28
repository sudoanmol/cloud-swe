import { createPrivateKey } from 'node:crypto';

import { z } from 'zod';

import { configuredModel } from './account/models.ts';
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
  // Where new sandboxes are made: `boat` is Boat (sandboxes/boat.ts), `instabox` is InstaBox
  // (sandboxes/instabox.ts), and `docker` is the test double inside
  // `bun run test`.
  WORKSPACE_BACKEND: z.enum(['boat', 'docker', 'instabox']),
  // The default model for a session that names none, at the first provider that has it. It runs at DEFAULT_EFFORT.
  MODEL_ID: z
    .string()
    .default('claude-opus-5-6')
    .transform((id, context) => {
      const model = configuredModel(id);
      if (!model) context.addIssue({ code: 'custom', message: 'No provider has this model' });

      return model ?? z.NEVER;
    }),
  // Each provider's key while no client has set one (account/credentials.ts).
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  OPENAI_API_KEY: optional,
  // For OpenCode Console and its plan Go.
  OPENCODE_API_KEY: optional,
  DOCKER_SANDBOX_URL: optional,
  DOCKER_SANDBOX_TOKEN: optional,
  // Boat's key, and the saved snapshot that its sandboxes start from (scripts/snapshot.ts).
  BOAT_API_KEY: optional,
  BOAT_SNAPSHOT: z.string().default('cloud-swe'),
  // The same for InstaBox.
  INSTABOX_API_KEY: optional,
  INSTABOX_SNAPSHOT: z.string().default('cloud-swe'),
  // How long a sandbox in the cloud stays awake after its last use. Never shorter than what a run asks for each time
  // (sandboxes/settings.ts).
  SANDBOX_IDLE_MINUTES: positive(15).refine((minutes) => minutes >= 6, 'must be 6 or more'),
  // Where the service answers that holds the tunnels to sandboxes in the cloud (deploy/cloud-swe-tunnels.service).
  TUNNELS_SOCKET: z.string().default('/run/cloud-swe-tunnels/api.sock'),
  // Enables the web_search and web_fetch tools; never enters a sandbox.
  FIRECRAWL_API_KEY: optional,
  // How often an active run renews its sandbox's deadline (sandboxes/settings.ts).
  KEEPALIVE_INTERVAL_SECONDS: positive(120),
  // Timings only tests change, to avoid waiting on real clocks.
  SANDBOX_STATE_CACHE_MS: positive(15_000),
  // How often one that still starts is looked at, at a provider that can't say when it is up (sandboxes/index.ts).
  SANDBOX_LOOK_MS: positive(2_000),
  // How long a sandbox may take to turn up at the provider when its create got no clear answer (sandboxes/provision.ts).
  SANDBOX_LANDING_MS: positive(5_000),
  // How often the first chat in line asks for a sandbox again, unless the provider says when, and how long any waits: for
  // memory on our own server, and for a provider in the cloud (sandboxes/room.ts), where the key of a create is good for 24
  // hours at least. One that doesn't answer is asked for the shorter time (`SILENT`). A sandbox in the cloud that got two
  // starts and didn't come up is left alone for `CLOUD_REST_MS`, and for longer after each further start.
  ROOM_RETRY_MS: positive(3_000),
  ROOM_WAIT_MS: positive(600_000),
  ROOM_SILENT_MS: positive(60_000),
  CLOUD_WAIT_MS: positive(23 * 3_600_000),
  CLOUD_SILENT_MS: positive(600_000),
  CLOUD_REST_MS: positive(300_000),
  COMMAND_SILENCE_MS: positive(15_000),
  COMMAND_STOP_MS: positive(5_000),
  COMMAND_RECONCILE_MS: positive(5_000),
  COMMAND_CONFIRM_MS: positive(2_000),
  // How long past its own time limit a command may take to report its end.
  COMMAND_GRACE_MS: positive(15_000),
  // How long an MCP server may take to connect, or to list its tools, and how long one of its tools may run.
  MCP_CONNECT_MS: positive(10_000),
  MCP_CALL_MS: positive(120_000),
  BACKGROUND_START_WAIT_MS: positive(5_000),
  // How often an agent is told that a command it waits for still runs.
  COMMAND_REMIND_MS: positive(1_800_000),
  DELIVERY_INTERVAL_MS: positive(15_000),
  // How often a live socket looks again at its sign-in, and at the sandbox of a chat it follows.
  LIVE_CHECK_MS: positive(15_000),
  // How long a session waits for a model's title before it keeps the provisional one.
  TITLE_TIMEOUT_MS: positive(30_000),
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

  // Nobody should land on a backend without having chosen it.
  const choices = names.has('WORKSPACE_BACKEND')
    ? '. WORKSPACE_BACKEND is where sandboxes run: `boat` or `instabox`'
    : '';

  throw new Error(`Missing or malformed settings: ${[...names].join(', ')}${choices}`);
}
