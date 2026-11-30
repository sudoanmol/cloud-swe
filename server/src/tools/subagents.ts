/**
 * Path: server/src/tools/subagents.ts
 * Used by: server/src/tools/{message-agent,registry}.ts.
 * Purpose: The orchestrator's `subagent` tool: spawns workers in their own conversations and worktrees, sends them messages, stops them, lists them and removes their worktrees; each answer comes back as a follow-up.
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
import { createWorktree, removeWorktree, worktreePath } from '../git/worktrees.ts';
import { deterministicUuid } from '../ids.ts';
import { toolDescriptions } from '../prompts/index.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { addThread, requireSession, threadOfConversation, updateThread } from '../thread-store.ts';
import { text } from '../tool-result.ts';
import {
  Anchor,
  holdSlot,
  oneAtATime,
  type ReporterInput,
  type reporterTask,
  slotHeld,
  type SubagentHost,
} from './subagent-tasks.ts';

/** Workers running at once in one session: the sandbox has 4 vCPUs and 8 GB. */
export const MAX_RUNNING_SUBAGENTS = 4;

const parameters = Type.Object({
  action: StringEnum(['spawn', 'send', 'stop', 'status', 'cleanup']),
  name: Type.Optional(
    Type.String({
      description:
        'spawn: the new worker’s name. stop: one worker, or * for all. status: one worker, or all without it. cleanup: the worker',
    }),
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
  deleteBranch: Type.Optional(Type.Boolean({ description: 'cleanup: also delete the worktree’s branch' })),
  force: Type.Optional(
    Type.Boolean({ description: 'cleanup: remove the worktree even with uncommitted changes, which are lost' }),
  ),
});

type Args = Static<typeof parameters>;

/** Whether a worker has work, or a message on its way to it that will start some. */
export const working = (storage: DurableObjectStorage, thread: Thread) =>
  runUnderWay(thread.run) ||
  thread.run.kind === 'uncertain' ||
  thread.pending.length > 0 ||
  slotHeld(storage, thread.id);

const subagents = (session: StoredSession) => session.threads.filter((thread) => thread.kind === 'subagent');

/** How many of the session's workers have or are about to have work. */
export async function workingCount(host: Pick<SubagentHost, 'thread' | 'storage'>, session: StoredSession) {
  const threads = await Promise.all(subagents(session).map((thread) => host.thread(thread.id)));

  return threads.filter((thread) => thread && working(host.storage, thread)).length;
}

/**
 * The tool, for the primary thread only, and the tasks behind it. A worker's conversation loses this tool and `worker.loses`,
 * so it can't ask the user anything or change the environment, and is offered `worker.gains`, deferred tools no other
 * conversation is. `modelKnown` says whether the provider has a model ID.
 */
export function subagentTool(
  host: ToolHost & SubagentHost,
  Reporter: ReturnType<typeof reporterTask>,
  worker: { loses: readonly ToolRegistration[]; gains: readonly ToolRegistration[] },
  modelKnown: (provider: string, id: string) => boolean,
) {
  const report = (api: ToolExecutionApi, input: ReporterInput, context: Context) =>
    api.commit(
      (tx) => tx.createTask(Reporter, input, { ownership: { kind: 'conversation' }, background: true }),
      context,
    );

  async function place(session: StoredSession, args: Args, name: string) {
    const repos = await readRepos(host.storage);

    if (!(args.worktree ?? repos.length > 0)) return { ok: true, worktree: null } as const;

    const repo =
      args.repo === undefined
        ? repos.find(({ base }) => base)
        : repos.find(({ url, path }) => url === args.repo || path === args.repo);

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

    if ((await workingCount(host, session)) >= MAX_RUNNING_SUBAGENTS)
      return text(`${MAX_RUNNING_SUBAGENTS} subagents are already working. Wait for one to report first.`, true);
    const placed = await place(session, args, name.data);

    if (!placed.ok) return text(placed.refusal, true);
    let dirty = false;

    if (placed.worktree) {
      const created = await createWorktree(host.env, await toolWorkspace(host), placed.worktree);

      if (!created.ok) return text(`The worktree could not be created:\n${created.output}`, true);
      dirty = created.dirty;
    }

    // One Pi commit: the worker's conversation, owned by an anchor of the caller's, with its model and fewer tools.
    const conversation = await api.commit(async (tx) => {
      const anchor = await tx.createTask(Anchor, null, { ownership: { kind: 'conversation' }, background: true });
      const child = await tx.createConversation({ ownership: { kind: 'task', taskId: anchor } });
      await configure(tx, child.id, {
        model,
        tools: { remove: [tool, ...worker.loses] },
        modelTools: { add: [...worker.gains] },
      });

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
      worktree: placed.worktree,
      createdAt: new Date().toISOString(),
    } as const;

    // A loser of a same-name race leaves an unreachable conversation, as a retried rewind does.
    if (!(await host.storage.transaction((tx) => addThread(tx, thread))))
      return text(`A subagent is already named ${name.data}; use send.`, true);
    const slot = holdSlot(host.storage, thread.id);
    const input = { from: primary.id, to: thread.id, message: task.data, mode: 'steer', kind: 'task', slot } as const;
    await report(api, input, context);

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

    if (shown && !working(host.storage, shown) && (await workingCount(host, session)) >= MAX_RUNNING_SUBAGENTS)
      return text(`${MAX_RUNNING_SUBAGENTS} subagents are already working. Wait for one to report first.`, true);

    const input = {
      from: primary.id,
      to: target.id,
      message: message.data,
      mode: args.mode === 'followUp' ? 'followUp' : 'steer',
      kind: 'message',
      slot: holdSlot(host.storage, target.id),
    } as const;

    await report(api, input, context);

    return text(`Sent to ${target.name}; its answer arrives as a message.`);
  }

  /** One worker, or every one for `*`: its run's normal cancellation, which also interrupts its commands. */
  async function stop(args: Args, api: ToolExecutionApi) {
    const all = subagents(await requireSession(host.storage));
    const targets = args.name === '*' ? all : all.filter((thread) => thread.name === args.name);

    if (targets.length === 0)
      return text(args.name === '*' ? 'No subagents.' : `No subagent is named ${args.name ?? ''}.`, true);

    const lines = await Promise.all(
      targets.map(async (thread) => {
        const outcome = await host.cancel(
          thread.id,
          await deterministicUuid(`subagent-stop:${api.callId}:${thread.id}`),
        );

        if (outcome === 'stopped') return `Stopped ${thread.name}.`;

        return outcome === 'idle'
          ? `${thread.name} was not running.`
          : `${thread.name} could not be confirmed stopped; try again.`;
      }),
    );

    return text(
      lines.join('\n'),
      lines.some((line) => line.includes('could not')),
    );
  }

  async function status(args: Args) {
    const session = await requireSession(host.storage);
    const listed = subagents(session).filter((thread) => args.name === undefined || thread.name === args.name);

    if (args.name !== undefined && listed.length === 0) return text(`No subagent is named ${args.name}.`, true);

    const lines = await Promise.all(
      listed.map(async (stored) => {
        const shown = await host.thread(stored.id);
        const now = await host.activity(stored.id);

        const where = stored.worktree
          ? `worktree ${stored.worktree.path} on branch ${stored.worktree.branch}`
          : 'no worktree, at the sandbox root';

        const owned = (shown?.todos ?? []).filter((todo) => todo.owner === stored.name);

        return [
          `${stored.name}: ${shown?.run.kind ?? 'unknown'}; ${where}`,
          ...now.map((call) => `  running ${call}`),
          ...owned.map((todo) => `  todo #${todo.id} [${todo.status}] ${todo.subject}`),
        ].join('\n');
      }),
    );

    return text(lines.length > 0 ? lines.join('\n') : 'No subagents.');
  }

  /** The reverse of spawn's worktree: removes it, and its branch when asked, then the thread works at the root. */
  async function cleanup(args: Args) {
    const stored = subagents(await requireSession(host.storage)).find((thread) => thread.name === args.name);

    if (!stored) return text(`No subagent is named ${args.name ?? ''}.`, true);

    if (!stored.worktree) return text(`${stored.name} has no worktree.`, true);
    const shown = await host.thread(stored.id);

    if (!shown || working(host.storage, shown))
      return text(`${stored.name} is working; stop it or wait for its report first.`, true);

    const options = { deleteBranch: args.deleteBranch ?? false, force: args.force ?? false };
    const removed = await removeWorktree(host.env, await toolWorkspace(host), stored.worktree, options);

    if (!removed.ok)
      return text(
        `Git did not remove the worktree of ${stored.name}. With uncommitted changes, commit them or pass force: true, which deletes them.\n${removed.output}`,
        true,
      );

    await host.storage.transaction((tx) =>
      updateThread(tx, stored.id, (thread) => ({ ...thread, cwd: null, worktree: null })),
    );

    const branch = options.deleteBranch ? ` and deleted branch ${stored.worktree.branch}` : '';

    return text(`Removed the worktree of ${stored.name}${branch}. Its transcript stays readable.`);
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
        // Checked against the cap and recorded one at a time, so parallel calls can't pass it or share a name together.
        case 'spawn':
          return oneAtATime(host.storage, () => spawn(args, api, caller, context));
        case 'send':
          return oneAtATime(host.storage, () => send(args, api, caller, context));
        case 'stop':
          return stop(args, api);
        case 'cleanup':
          return cleanup(args);
        default:
          return status(args);
      }
    },
  });

  return { tool, tasks: [Anchor, Reporter] };
}
