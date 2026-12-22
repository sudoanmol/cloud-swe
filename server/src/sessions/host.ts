/**
 * Path: server/src/sessions/host.ts
 * Used by: server/src/services.ts, server/src/sessions/{controller,registry}.ts.
 * Purpose: Puts together what a session works with: its rows, images, models, and its Pi harness with the tools and sandbox Pi calls through it.
 */

import { join } from 'node:path';

import type { Harness } from '@earendil-works/pi-durable';

import { Attachments } from '../attachments.ts';
import type { Credentials } from '../credentials.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { LocalPiHarness } from '../pi-harness.ts';
import { commandReconciler } from '../sandbox/command-lifecycle.ts';
import { environment } from '../sandbox/environment.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { SessionStore } from '../session-store.ts';
import { toolRegistry } from '../tools/registry.ts';
import type { Workspaces } from '../workspaces/lifecycle.ts';
import type { MessageHost } from './messages.ts';
import { sessionModels } from './models.ts';
import { imageStore } from './tool-images.ts';

/** What a session shares with the rest of the server. */
export type SessionDeps = { env: Env; db: StateDb; credentials: Credentials; workspaces: Workspaces };

export type SessionHost = ToolHost & MessageHost & { models: ReturnType<typeof sessionModels> };

/** The folder under DATA_DIR that holds every session's Pi file. */
export const sessionsRoot = (dataDir: string) => join(dataDir, 'sessions');

export const piFile = (dataDir: string, id: string) => join(sessionsRoot(dataDir), `${id}.db`);

/** `changed` tells clients about a change Pi doesn't publish; `opened` runs each time Pi opens. */
export function sessionHost(
  { env, db, credentials, workspaces }: SessionDeps,
  id: string,
  { changed, opened }: { changed: () => void; opened: (pi: Harness) => void },
): SessionHost {
  const attachments = new Attachments(db, env.DATA_DIR, id);
  const models = sessionModels(credentials, (attachment) => attachments.modelImage(attachment));

  const harness = new LocalPiHarness(
    piFile(env.DATA_DIR, id),
    () => ({
      models,
      registry: toolRegistry(host, imageStore(attachments)),
      env: () => environment(host),
      settings: { steeringMode: 'all', followUpMode: 'one-at-a-time' },
    }),
    opened,
  );

  const host: SessionHost = {
    env,
    store: new SessionStore(db, id),
    attachments,
    workspaces,
    credentials,
    models,
    harness,
    reconciler: commandReconciler(env, () => host, changed),
  };

  return host;
}
