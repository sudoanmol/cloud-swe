import { join } from 'node:path';

import type { Harness } from '@earendil-works/pi-durable';

import type { Credentials } from '../account/credentials.ts';
import { commandReconciler } from '../commands/interrupt.ts';
import { environment } from '../commands/pi-environment.ts';
import { LocalPiHarness } from '../core/pi-harness.ts';
import { SessionStore } from '../core/session-store.ts';
import type { ToolHost } from '../core/tool-host.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { secretValues } from '../environments/environments.ts';
import { Attachments } from '../images/attachments.ts';
import { imageStore } from '../images/capture.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import { SessionTrace } from '../telemetry.ts';
import { toolRegistry } from '../tools/registry.ts';
import type { MessageHost } from './messages.ts';
import { sessionModels } from './pi-models.ts';

/** What a session shares with the rest of the server. */
export type SessionDeps = { env: Env; db: StateDb; credentials: Credentials; workspaces: Workspaces };

export type SessionHost = ToolHost & MessageHost & { models: ReturnType<typeof sessionModels>; trace: SessionTrace };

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
  const store = new SessionStore(db, id);

  const trace = new SessionTrace(id, () => {
    const environment = store.session()?.environment;

    return [...credentials.secrets(), ...(environment ? secretValues(db, environment) : [])];
  });

  const models = sessionModels(credentials, (attachment) => attachments.modelImage(attachment), trace);

  const harness = new LocalPiHarness(
    piFile(env.DATA_DIR, id),
    () => ({
      models,
      registry: toolRegistry(host, imageStore(attachments), trace),
      env: () => environment(host),
      settings: { steeringMode: 'all', followUpMode: 'one-at-a-time' },
    }),
    opened,
  );

  const host: SessionHost = {
    env,
    store,
    attachments,
    workspaces,
    credentials,
    models,
    trace,
    harness,
    reconciler: commandReconciler(env, () => host, changed),
  };

  return host;
}
