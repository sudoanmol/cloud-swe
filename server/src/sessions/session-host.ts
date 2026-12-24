import type { Credentials } from '../account/credentials.ts';
import { carryOutStops } from '../commands/background-requests.ts';
import { commandReconciler } from '../commands/reconciler.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { secretValues } from '../environments/environments.ts';
import { Guidance } from '../guidance/guidance.ts';
import { Inputs } from '../harness/inputs.ts';
import { Live } from '../harness/live.ts';
import { Runner } from '../harness/runner.ts';
import { SessionStore } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { isScout, taskEnded, type Threads } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { Attachments } from '../images/attachments.ts';
import { keepImages } from '../images/capture.ts';
import type { Mcp } from '../mcp/index.ts';
import { mcpSecrets } from '../mcp/servers.ts';
import { mcpTools } from '../mcp/tools.ts';
import { environmentDue, systemPrompt } from '../prompts/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import { SessionTrace } from '../telemetry.ts';
import { scriptTool } from '../tools/codemode.ts';
import { toolsOf } from '../tools/registry.ts';
import { besideFirecrawl } from '../tools/web/web-tools.ts';
import { dismissWork } from './cancellation.ts';
import { sessionModels } from './pi-models.ts';

/** What a session shares with the rest of the server. */
export type SessionDeps = {
  env: Env;
  db: StateDb;
  credentials: Credentials;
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

/** Every value the server knows that belongs in no trace and no search result of a session in this environment. */
export const knownSecrets = ({ db, credentials }: SecretsHost, environment?: string | null) => [
  ...credentials.secrets(),
  ...mcpSecrets(db),
  ...(environment ? secretValues(db, environment) : []),
];

/** `changed` runs whenever something a client sees may have changed, `woken` once a tool has woken the sandbox. */
export function sessionHost(deps: SessionDeps, id: string, changed: () => void, woken: () => void): SessionHost {
  const { env, db, credentials, mcp, workspaces, sessions: threads } = deps;
  const store = new SessionStore(db, id);
  const secrets = () => knownSecrets(deps, store.session()?.environment);
  const transcript = new Transcript(db, id, secrets);
  const inputs = new Inputs(db, id, transcript);
  const attachments = new Attachments(db, env.DATA_DIR, id);
  const live = new Live();
  const trace = new SessionTrace(id, secrets);
  const models = sessionModels(credentials, (attachment) => attachments.modelImage(attachment), trace);
  const reconciler = commandReconciler(env, () => tools, changed);
  const tools: ToolHost = { env, store, transcript, workspaces, credentials, mcp, threads, reconciler, woken };
  const guidance = new Guidance(tools);
  const own = toolsOf(tools, guidance);
  const withMcp = [...own, ...mcpTools(tools)];
  const withFirecrawl = besideFirecrawl(withMcp);

  // Read for each request, so a chat that is open gets the tools with the first server that is added.
  const offered = () => {
    if (mcp.servers.isEmpty() || isScout(store)) return own;

    return mcp.servers.offers('firecrawl_search') ? withFirecrawl : withMcp;
  };

  // A script can call every MCP server, which a scout can't.
  const hasScripts = env.HARNESS_TRY.includes('scripts') && !isScout(store);
  const scripts = hasScripts ? [scriptTool({ ...tools, tools: offered, models, trace })] : [];

  const runner = new Runner({
    store,
    transcript,
    inputs,
    live,
    models,
    tools: () => [...offered(), ...scripts],
    systemPrompt: systemPrompt(id),
    notices: (conversation, context) => [...environmentDue(store, context), ...guidance.due(conversation, context)],
    keepImages: keepImages(attachments),
    trace,
    runEnded: () => {
      const { conversationId, archivedAt } = store.requireSession();

      // What the run leaves behind would start an archived chat again.
      if (archivedAt !== null && inputs.running(conversationId).length === 0) {
        dismissWork({ store, inputs, transcript, threads });
        queueMicrotask(() => void carryOutStops(tools, changed));
      }

      const parent = taskEnded({ store, inputs, transcript });
      if (parent) threads.arrived(parent);
    },
    changed,
  });

  return { ...tools, inputs, live, runner, attachments, models, trace, secrets };
}
