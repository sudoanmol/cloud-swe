/**
 * Path: server/src/tools/subagents.ts
 * Used by: server/src/tools/registry.ts.
 * Purpose: The orchestrator's `subagent` tool: spawns workers in their own conversations and worktrees, sends them messages and lists them; each answer comes back as a follow-up.
 */

import {
  runUnderWay,
  sessionTitle,
  SUBAGENT_LIMIT,
  SubagentName,
  SubmitMessageRequest,
  type Thread,
} from '@cloud-swe/protocol';
import { BranchName } from '@cloud-swe/protocol/git';
import type { StoredSession, StoredThread } from '@cloud-swe/protocol/storage';
import type { Context } from '@earendil-works/chord/context';
import { type Static, StringEnum, Type } from '@earendil-works/pi-ai';
import { configure, defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';

import { branchSuffix, readRepos } from '../git/repos.ts';
import { createWorktree, type Worktree, worktreePath } from '../git/worktrees.ts';
import { toolDescriptions } from '../prompts/index.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { addThread, requireSession, threadOfConversation } from '../thread-store.ts';
import { text } from '../tool-result.ts';
import { Anchor, type ReporterInput, reporterTask, type SubagentHost } from './subagent-tasks.ts';

/** Workers running at once in one session: the sandbox has 4 vCPUs and 8 GB. */
const MAX_RUNNING_SUBAGENTS = 4;

const parameters = Type.Object({
  action: StringEnum(['spawn', 'send', 'status']),
  name: Type.Optional(
    Type.String({ description: 'spawn: the new worker’s name. status: one worker, or all without it' }),
  ),
  task: Type.Optional(Type.String({ description: 'spawn: the worker’s task, its first message' })),
  worktree: Type.Optional(
    Type.Boolean({ description: 'spawn: work in its own Git worktree; default true with a repo' }),
  ),
  repo: Type.Optional(Type.String({ description: 'spawn: URL or path of a registered repo; default the base repo' })),
  branch: Type.Optional(Type.String({ description: 'spawn: the worktree’s new branch' })),
  model: Type.Optional(Type.String({ description: 'spawn: model ID for the worker; default the session’s' })),
  to: Type.Optional(Type.String({ description: 'send: the worker’s name' })),
  message: Type.Optional(Type.String({ description: 'send: the message' })),
  mode: Type.Optional(StringEnum(['steer', 'followUp'], { description: 'send: default steer' })),
});

type Args = Static<typeof parameters>;

/** Whether a worker has or is about to have work: a fresh one's task is on its way. */
const working = (thread: Thread) =>
  runUnderWay(thread.run) || ['idle', 'uncertain'].includes(thread.run.kind) || thread.pending.length > 0;

const subagents = (session: StoredSession) => session.threads.filter((thread) => thread.kind === 'subagent');

/**
 * The tool, for the primary thread only, and the tasks behind it. `workerLoses` are the tools a worker's conversation
 * loses besides this one, so it can't ask the user anything or change the environment. `modelKnown` says whether the
 * provider has a model ID.
 */
export function subagentTool(
  host: ToolHost & SubagentHost,
  workerLoses: readonly ToolRegistration[],
  modelKnown: (provider: string, id: string) => boolean,
) {
  const Reporter = reporterTask(host);
  // Spawns are checked and recorded one at a time, so parallel calls can't pass the cap or share a name together.
  let spawning: Promise<unknown> = Promise.resolve();

  const report = (api: ToolExecutionApi, input: ReporterInput, context: Context) =>
    api.commit(
      (tx) => tx.createTask(Reporter, input, { ownership: { kind: 'conversation' }, background: true }),
      context,
    );

  const workingCount = async (session: StoredSession) => {
    const threads = await Promise.all(subagents(session).map((thread) => host.thread(thread.id)));

    return threads.filter((thread) => thread && working(thread)).length;
  };

  async function place(session: StoredSession, args: Args, name: string) {
    const repos = await readRepos(host.storage);

    if (!(args.worktree ?? repos.length > 0)) return { ok: true, worktree: null } as const;

    const repo =
      args.repo === undefined
        ? repos.find(({ base }) => base)
        : repos.find(({ url, path }) => [url, path].includes(args.repo ?? ''));

    if (!repo)
      return {
        ok: false,
        refusal:
          args.repo === undefined
            ? 'The session has no repository; pass worktree: false.'
            : `No registered repository is ${args.repo}.`,
      } as const;
    const branch = BranchName.safeParse(args.branch ?? `cloud-swe/${name}-${branchSuffix(session.id)}`);

    if (!branch.success) return { ok: false, refusal: 'Invalid branch name.' } as const;

    return { ok: true, worktree: { repoPath: repo.path, path: worktreePath(name), branch: branch.data } } as const;
  }

  async function spawn(args: Args, api: ToolExecutionApi, primary: StoredThread, context: Context) {
    const name = SubagentName.safeParse(args.name);

    if (!name.success)
      return text('Invalid name: use 1-32 lowercase letters, digits and dashes, starting with a letter.', true);
    const task = SubmitMessageRequest.shape.text.safeParse(args.task);

    if (!task.success) return text('spawn needs a task of at most 64000 characters.', true);
    const session = await requireSession(host.storage);
    const model = { provider: session.model.provider, modelId: args.model ?? session.model.id };

    if (!modelKnown(model.provider, model.modelId)) return text(`Unknown model ${model.modelId}.`, true);

    if (subagents(session).some((thread) => thread.name === name.data))
      return text(`A subagent is already named ${name.data}; use send.`, true);

    if (subagents(session).length >= SUBAGENT_LIMIT)
      return text(`This session already has ${SUBAGENT_LIMIT} subagents.`, true);

    if ((await workingCount(session)) >= MAX_RUNNING_SUBAGENTS)
      return text(`${MAX_RUNNING_SUBAGENTS} subagents are already working. Wait for one to report first.`, true);
    const placed = await place(session, args, name.data);

    if (!placed.ok) return text(placed.refusal, true);
    let dirty = false;

    if (placed.worktree) {
      const created = await createWorktree(host, await toolWorkspace(host), placed.worktree);

      if (!created.ok) return text(`The worktree could not be created:\n${created.output}`, true);
      dirty = created.dirty;
    }

    // One Pi commit: the worker's conversation, owned by an anchor of the caller's, with its model and fewer tools.
    const conversation = await api.commit(async (tx) => {
      const anchor = await tx.createTask(Anchor, null, { ownership: { kind: 'conversation' }, background: true });
      const child = await tx.createConversation({ ownership: { kind: 'task', taskId: anchor } });
      await configure(tx, child.id, { model, tools: { remove: [tool, ...workerLoses] } });

      return String(child.id);
    }, context);

    const thread = {
      id: crypto.randomUUID(),
      kind: 'subagent',
      name: name.data,
      parentThreadId: primary.id,
      conversationId: conversation,
      title: sessionTitle(task.data) || null,
      cwd: placed.worktree?.path ?? null,
      worktree: placed.worktree satisfies Worktree | null,
      createdAt: new Date().toISOString(),
    } as const;

    // A loser of a same-name race leaves an unreachable conversation, as a retried rewind does.
    if (!(await host.storage.transaction((tx) => addThread(tx, thread))))
      return text(`A subagent is already named ${name.data}; use send.`, true);
    await report(api, { from: primary.id, to: thread.id, message: task.data, mode: 'steer', kind: 'task' }, context);

    const result = {
      name: name.data,
      threadId: thread.id,
      conversationId: conversation,
      worktree: thread.worktree?.path ?? null,
      branch: thread.worktree?.branch ?? null,
    };

    const warning = dirty
      ? '\nThe checkout has uncommitted changes, which the worktree does not have: it starts from HEAD.'
      : '';

    return text(`Started ${name.data}; its answer arrives as a message.\n${JSON.stringify(result)}${warning}`);
  }

  async function send(args: Args, api: ToolExecutionApi, primary: StoredThread, context: Context) {
    const session = await requireSession(host.storage);
    const target = subagents(session).find((thread) => thread.name === args.to);

    if (!target) return text(`No subagent is named ${args.to ?? ''}.`, true);
    const message = SubmitMessageRequest.shape.text.safeParse(args.message);

    if (!message.success) return text('send needs a message of at most 64000 characters.', true);
    const shown = await host.thread(target.id);

    if (shown && !working(shown) && (await workingCount(session)) >= MAX_RUNNING_SUBAGENTS)
      return text(`${MAX_RUNNING_SUBAGENTS} subagents are already working. Wait for one to report first.`, true);

    const input = {
      from: primary.id,
      to: target.id,
      message: message.data,
      mode: args.mode === 'followUp' ? 'followUp' : 'steer',
      kind: 'message',
    } as const;

    await report(api, input, context);

    return text(`Sent to ${target.name}; its answer arrives as a message.`);
  }

  async function status(args: Args) {
    const session = await requireSession(host.storage);
    const listed = subagents(session).filter((thread) => args.name === undefined || thread.name === args.name);

    const lines = await Promise.all(
      listed.map(async (stored) => {
        const shown = await host.thread(stored.id);

        const where = stored.worktree
          ? `worktree ${stored.worktree.path} on branch ${stored.worktree.branch}`
          : 'no worktree, at the sandbox root';

        return `${stored.name}: ${shown?.run.kind ?? 'unknown'}; ${where}`;
      }),
    );

    return text(lines.length > 0 ? lines.join('\n') : 'No subagents.');
  }

  const tool: ToolRegistration = defineTool({
    name: 'subagent',
    description: toolDescriptions.subagent,
    parameters,
    callers: ['model'],
    // Not rerun after a crash: a repeated spawn or send could start work twice. The model sees the interrupted call and
    // can check with status.
    replay: 'unsafe',
    async execute(args, api, context) {
      const session = await requireSession(host.storage);
      const caller = threadOfConversation(session, String(api.conversationId));

      if (caller.kind !== 'primary') return text('Only the orchestrator can manage subagents.', true);

      switch (args.action) {
        case 'spawn': {
          const run = spawning.then(() => spawn(args, api, caller, context));
          spawning = run.catch(() => undefined);

          return run;
        }

        case 'send':
          return send(args, api, caller, context);
        default:
          return status(args);
      }
    },
  });

  return { tool, tasks: [Anchor, Reporter] };
}
