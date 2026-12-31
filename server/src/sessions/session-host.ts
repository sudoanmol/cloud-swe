import type { Credentials } from '../account/credentials.ts';
import type { ModelLists } from '../account/model-lists.ts';
import { Attachments } from '../attachments/attachments.ts';
import { keepImages } from '../attachments/capture.ts';
import { type Images, imagesLeftOut } from '../attachments/image-refs.ts';
import { hasUnplacedAttachments, placeAttachments } from '../attachments/placing.ts';
import { commandReconciler } from '../commands/reconciler.ts';
import { stillRunningDue } from '../commands/still-running.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { secretValues } from '../environments/environments.ts';
import { Guidance } from '../guidance/guidance.ts';
import { learnAgain } from '../guidance/repo-files.ts';
import { Inputs } from '../harness/inputs.ts';
import { Live } from '../harness/live.ts';
import { Runner } from '../harness/runner.ts';
import { SessionStore } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { taskEnded, type Threads } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { Mcp } from '../mcp/index.ts';
import { mcpSecrets } from '../mcp/servers.ts';
import { environmentDue, systemPrompt } from '../prompts/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import { SessionTrace } from '../telemetry.ts';
import { toolsOf } from '../tools/registry.ts';
import { imageRoom, sessionModels } from './pi-models.ts';

/** What a session shares with the rest of the server. */
export type SessionDeps = {
  env: Env;
  db: StateDb;
  credentials: Credentials;
  modelLists: ModelLists;
  mcp: Mcp;
  workspaces: Workspaces;
  sessions: Threads;
};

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

/** What knows the account's secrets, the environments' and the MCP servers'. */
export type SecretsHost = { db: StateDb; credentials: Pick<Credentials, 'secrets'> };

/** Every value the server knows that belongs in no trace and no search result of the session. */
export function knownSecrets({ db, credentials }: SecretsHost, id: string) {
  const session = new SessionStore(db, id).session();
  const environments = session ? [session.environment ?? [], session.earlierEnvironments].flat() : [];

  return [...credentials.secrets(), ...mcpSecrets(db), ...environments.flatMap((name) => secretValues(db, name))];
}

/** `changed` runs whenever something a client sees may have changed, `woken` once a tool has woken the sandbox. */
export function sessionHost(deps: SessionDeps, id: string, changed: () => void, woken: () => void): SessionHost {
  const { env, db, credentials, modelLists, mcp, workspaces, sessions: threads } = deps;
  const store = new SessionStore(db, id);
  const secrets = () => knownSecrets(deps, id);
  const transcript = new Transcript(db, id, secrets);
  const inputs = new Inputs(db, id, transcript);
  const attachments = new Attachments(db, env.DATA_DIR, id);
  const live = new Live();
  const trace = new SessionTrace(id, secrets);
  const images: Images = {
    modelImage: (image) => attachments.modelImage(image),
    modelLength: (image) => attachments.modelLength(image),
  };
  const models = sessionModels(credentials, images, trace);
  const reconciler = commandReconciler(env, () => tools, changed);
  const tools: ToolHost = {
    env,
    store,
    transcript,
    workspaces,
    credentials,
    modelLists,
    mcp,
    threads,
    reconciler,
    placeAttachments: (owner, sandbox, signal) => placeAttachments(deps, owner, sandbox, signal),
    woken,
  };
  const guidance = new Guidance(tools);
  // The same for the whole chat, whatever is added or changed meanwhile: a request begins with them, so one byte of
  // difference would lose the model's cache (server/test/sessions/prompt-cache.test.ts).
  const all = toolsOf(tools, guidance);

  const runner = new Runner({
    store,
    transcript,
    inputs,
    live,
    models,
    tools: () => all,
    systemPrompt: systemPrompt(id),
    notices: (conversation, context) => {
      const waiting = store.takeNotice();

      return [
        ...(waiting === null ? [] : [{ source: 'server', text: waiting }]),
        ...environmentDue(store, context),
        ...guidance.due(conversation, context),
        ...stillRunningDue(store, context),
      ];
    },
    learnAgain: () => learnAgain(tools),
    keepImages: keepImages(attachments),
    imagesLeftOut: (messages, model) => imagesLeftOut(messages, images, imageRoom(model)),
    prepareCopy: () => {
      const place = store.place();

      if (!place || !store.repos().baseUrl || hasUnplacedAttachments(db, place.sessionId, place.workspaceId))
        return undefined;

      return workspaces.prepareCopy(place.sessionId, place.workspaceId);
    },
    trace,
    runEnded: () => {
      const parent = taskEnded({ store, inputs, transcript });
      if (parent) threads.arrived(parent);
    },
    changed,
  });

  return { ...tools, inputs, live, runner, attachments, models, trace, secrets };
}
