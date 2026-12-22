/**
 * Path: server/src/index.ts
 * Used by: server/package.json (bun run start).
 * Purpose: The server process: reads the settings, opens the databases, listens on loopback, and closes both in order when it is told to stop.
 */

import { createApp } from './app.ts';
import { readEnv } from './env.ts';
import { Services } from './services.ts';

// Everything the server writes is for its own user only: databases, their logs, and images.
process.umask(0o077);

const env = readEnv(process.env);

const services = new Services(env);

const app = createApp(services);

// Loopback only: Tailscale terminates https and forwards to it, so nothing outside the tailnet can reach the API.
const server = Bun.serve({ hostname: '127.0.0.1', port: env.PORT, fetch: app.fetch });

services.start();

let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  await server.stop();
  await services.close();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void stop());
