import type { Credentials } from '../account/credentials.ts';
import { commandReconciler } from '../commands/interrupt.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { secretValues } from '../environments/environments.ts';
import { Guidance } from '../guidance/guidance.ts';
import { Inputs } from '../harness/inputs.ts';
import { Live } from '../harness/live.ts';
import { Runner } from '../harness/runner.ts';
import { SessionStore } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { Attachments } from '../images/attachments.ts';
import { keepImages } from '../images/capture.ts';
import { systemPrompt } from '../prompts/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import { SessionTrace } from '../telemetry.ts';
import { toolsOf } from '../tools/registry.ts';
import { sessionModels } from './pi-models.ts';

/** What a session shares with the rest of the server. */
export type SessionDeps = { env: Env; db: StateDb; credentials: Credentials; workspaces: Workspaces };

/** One session: what is stored of it, what is going on in it, and what runs it. */
export type SessionHost = ToolHost & {
  inputs: Inputs;
  live: Live;
  runner: Runner;
  attachments: Attachments;
  models: ReturnType<typeof sessionModels>;
  trace: SessionTrace;
  /** Every value the server knows that nothing it shows or sends of the session may hold. */
  secrets: () => string[];
};

/** What knows the account's secrets and the environments'. */
export type SecretsHost = { db: StateDb; credentials: Pick<Credentials, 'secrets'> };

/** Every value the server knows that belongs in no trace and no search result of a session in this environment. */
export const knownSecrets = ({ db, credentials }: SecretsHost, environment?: string | null) => [
  ...credentials.secrets(),
  ...(environment ? secretValues(db, environment) : []),
];

/** `changed` runs whenever something a client sees may have changed. */
export function sessionHost(deps: SessionDeps, id: string, changed: () => void): SessionHost {
  const { env, db, credentials, workspaces } = deps;
  const store = new SessionStore(db, id);
  const secrets = () => knownSecrets(deps, store.session()?.environment);
  const transcript = new Transcript(db, id, secrets);
  const inputs = new Inputs(db, id, transcript);
  const attachments = new Attachments(db, env.DATA_DIR, id);
  const live = new Live();
  const trace = new SessionTrace(id, secrets);
  const models = sessionModels(credentials, (attachment) => attachments.modelImage(attachment), trace);
  const reconciler = commandReconciler(env, () => tools, changed);
  const tools: ToolHost = { env, store, transcript, workspaces, credentials, reconciler };
  const guidance = new Guidance(tools);
  const own = toolsOf(tools, guidance);

  const runner = new Runner({
    store,
    transcript,
    inputs,
    live,
    models,
    tools: () => own,
    systemPrompt: () => systemPrompt(store),
    notices: (conversation, context) => guidance.due(conversation, context),
    keepImages: keepImages(attachments),
    trace,
    changed,
  });

  return { ...tools, inputs, live, runner, attachments, models, trace, secrets };
}
