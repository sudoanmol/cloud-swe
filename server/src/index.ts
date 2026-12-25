import { createApp } from './app.ts';
import { readEnv } from './env.ts';
import { logEvent } from './lib/errors.ts';
import { Services } from './services.ts';
import { startTelemetry, stopTelemetry } from './telemetry.ts';

// Everything the server writes is for its own user only: databases, their logs, and images.
process.umask(0o077);

const env = readEnv(process.env);
startTelemetry(env);
const services = new Services(env);
const app = createApp(services);

// Loopback only: Tailscale terminates https and forwards to it, so nothing outside the tailnet can reach the API.
// No idle limit: a request may wait minutes for a sandbox to start.
// Listening comes before any session's work: a second server finds the port taken and stops, so two never run one session.
const server = Bun.serve({ hostname: '127.0.0.1', port: env.PORT, fetch: app.fetch, idleTimeout: 0 });

// deploy/deploy.sh unpacks each release into a folder named after its commit.
const version = /\/releases\/([^/]+)\//.exec(process.cwd())?.[1] ?? 'unreleased';
logEvent('Server started', { version });
services.start();

let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  logEvent('Server stopping', { version });
  // Takes no new connection, then closes the sessions, which ends their event streams, then whatever is still open.
  void server.stop();
  await services.close();
  await stopTelemetry();
  await server.stop(true);
  // Anything still open would keep the process.
  process.exit();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void stop());
