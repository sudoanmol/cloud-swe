import { ModelProvider, OperationId, SessionId, SessionTitle, ThinkingEffort } from '@cloud-swe/protocol';
import { Effect, Schedule } from 'effect';
import { z } from 'zod';

import { effortsOf, nearestEffort, PROVIDERS } from '../account/models.ts';
import { runAbortable } from '../lib/concurrency.ts';
import { renderMessage } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { text } from '../lib/tool-result.ts';
import type { CallRef } from './entries.ts';
import { findInHistory, newestHistory, readEntry } from './history.ts';
import { Inputs } from './inputs.ts';
import { asRead, fromAgent, named } from './said.ts';
import { SessionStore, SUBAGENT } from './session-store.ts';
import { type RunModel, Transcript } from './store.ts';
import {
  allowSubagent,
  firstReport,
  isSent,
  leftBehind,
  letGo,
  sees,
  send,
  silenced,
  subagents,
  type Thread,
  thread,
  visible,
  waitOf,
  writesTo,
} from './threads.ts';
import { through } from './tool-call.ts';
import type { ToolHost } from './tool-host.ts';
import { defineTool, type Tool } from './tools.ts';

// The tools of an agent that works with others: subagents of its own, and the chats it may see.

const LISTED = 30;
// How often a call looks for the report it waits for.
const REPORT_POLL_MS = 500;

/** One name for what a call sends, so that a call that runs again sends nothing twice. */
const operationOf = (kind: string, { entryId, callId }: CallRef) =>
  OperationId.parse(deterministicUuid(`${kind}:${entryId}:${callId}`));

const titled = (host: Pick<ToolHost, 'store'>, id: string) =>
  named(id, new SessionStore(host.store.db, id).session()?.title);

/** Throws when the agent may send nothing now. The caller sends in the same step, so nothing comes in between. */
function allowSending(host: Pick<ToolHost, 'store' | 'transcript'>) {
  const why = silenced({ store: host.store, inputs: new Inputs(host.store.db, host.store.id, host.transcript) });

  if (why) throw new Error(why);
}

type Paying = Pick<ToolHost, 'store' | 'transcript' | 'credentials'>;

const ownModel = ({ store, transcript }: Paying): RunModel =>
  transcript.requireConversation(store.requireSession().conversationId).model;

/** Throws when nobody pays for a provider's models, with those that can run. */
function needPayer({ credentials }: Paying, provider: ModelProvider) {
  const paid = ModelProvider.options.filter((one) => credentials.modelStatus(one).configured);

  if (!paid.includes(provider))
    throw new Error(`The user has no key for ${provider}, so its models can't run. These can: ${paid.join(', ')}`);
}

/** The model a subagent runs at: the agent's own, unless the call names another as `model_list` does. */
function modelFor(host: Paying, asked: { model?: string; effort?: ThinkingEffort }): RunModel {
  const own = ownModel(host);
  const [, payer, id = ''] = /^([^/]+)\/(.+)$/.exec(asked.model ?? `${own.provider}/${own.id}`) ?? [];
  const { data: provider } = ModelProvider.safeParse(payer);
  const model = provider && PROVIDERS[provider].getModels().find((listed) => listed.id === id);

  if (!provider || !model)
    throw new Error(`There is no model ${asked.model ?? own.id}. ${through('model_list', {})} lists them`);
  needPayer(host, provider);
  const efforts = effortsOf(model);
  if (asked.effort && !efforts.includes(asked.effort))
    throw new Error(`${id} takes no effort ${asked.effort}, only ${efforts.join(', ')}`);

  return { provider, id, effort: asked.effort ?? nearestEffort({ provider, id }, own.effort) };
}

/**
 * Waits for a subagent's first report. It has none to give once its task was closed. When the person writes meanwhile the
 * call returns without it, or the agent would read their message only after the subagent has ended.
 */
function awaitReport(host: ToolHost, child: string, signal: AbortSignal): Promise<string> {
  const { store, transcript } = host;
  const { db } = store;
  const inputs = new Inputs(db, store.id, transcript);

  const check = Effect.sync((): string | undefined => {
    const wait = waitOf(db, child);
    const report = firstReport(db, child);

    if (wait === 'open' && report && report !== 'held') return asRead(report);
    if (wait === 'stopped' || (!report && !thread(db, child)?.owesReport))
      return `Subagent ${child} was stopped before it reported.`;

    if (wait === 'open' && inputs.hasSteer(store.requireSession().conversationId)) letGo(db, child);
    // Also in a call that runs again after a restart: the report may have come as a message by now.
    if (waitOf(db, child) === 'let go')
      return `Subagent ${child} goes on with its task: the user sent a message, so this call no longer waits. The report comes to you as a message.`;

    return undefined;
  });

  return runAbortable(
    check.pipe(
      Effect.repeat({ until: (answer) => answer !== undefined, schedule: Schedule.spaced(REPORT_POLL_MS) }),
      Effect.map((answer) => answer ?? ''),
    ),
    signal,
  );
}

export const delegateTool = (host: ToolHost) =>
  defineTool({
    name: 'delegate_task',
    description: `Give a task to a subagent: an agent like you, with your tools and a session of its own. Use one for work that stands on its own and takes many steps, such as a search through much code, a review or a change, or for several at once. Do small things yourself: a subagent costs a whole conversation. It knows only what \`task\` says, so give it the goal, what you already know, the files that matter, and what to report.

\`isolation\` says where it works:
- \`shared\`: in your sandbox, on your files as they are. For one that changes nothing, as in a search or a review: say so in the task.
- \`sandbox\`: in a copy of your sandbox, in which nothing runs yet. For one that changes files. It can't push: its commits come into your clone as a branch, with its report. If no sandbox can be started, it works in a worktree.
- \`worktree\`: in your sandbox, in a Git worktree of your base repository. For a small, quick change, or for work that needs something that runs in yours, such as a dev server. Its report says how to take its commits. Pushing stays with you, unless the task says otherwise.

One that changes files begins at your last commit, so commit first what it needs. Without a base repository or a commit, use \`shared\`.

Its report comes to you as a message, also after you ended your turn, so don't wait or ask for it. With \`wait\` this call returns it instead, unless the user writes first.`,
    parameters: z.object({
      title: SessionTitle.describe('A few words that name the task'),
      task: z.string().trim().min(1).max(50_000),
      isolation: z
        .enum(['shared', 'sandbox', 'worktree'])
        .describe('`shared` for one that changes nothing, and as a rule `sandbox` for one that changes files'),
      wait: z.boolean().default(false).describe('Return only when it is done, with its report'),
      model: z
        .string()
        .optional()
        .describe(
          `Default yours. Another by the name that ${through('model_list', {})} gives it: a cheaper one for simple work, another company's for a second opinion, and a dearer one only when the user asked for it`,
        ),
      effort: ThinkingEffort.optional().describe('How hard it thinks. Default yours'),
    }),
    replay: 'safe',
    async execute({ title, task, isolation, wait, ...asked }, asking) {
      const { ref, signal } = asking;

      const made = await host.threads.delegate(host.store.id, {
        operationId: operationOf('task', ref),
        title,
        hasOwnSandbox: isolation === 'sandbox',
        hasWorktree: isolation === 'worktree',
        text: task,
        model: () => modelFor(host, asked),
        call: wait ? ref : null,
        asking,
      });

      if (!made.ok) return text(renderMessage(made.code, made.params), true);
      const { id, instead, leftOut } = made.value;
      const more = [instead, leftOut].flatMap((said) => (said ? [`\n\n${said}`] : [])).join('');

      if (!wait)
        return text(
          `Subagent ${id} ("${title}") is working on it. Its report will come to you. To look in between, use ${through('task_status', { session: id })}.${more}`,
        );

      return text(`${await awaitReport(host, id, signal)}${more}`);
    },
  });

/** One of the chat's own subagents. */
function ownSubagent({ store }: ToolHost, id: string): Thread {
  const found = thread(store.db, id);

  if (found?.parent !== store.id) throw new Error(`You have no subagent ${id}`);

  return found;
}

/** Where a subagent's task stands, what it said last and what it has cost. */
function status(host: ToolHost, { id, owesReport }: Thread): string {
  const { db } = host.store;
  const store = new SessionStore(db, id);
  const transcript = new Transcript(db, id, () => []);
  const inputs = new Inputs(db, id, transcript);
  const { conversationId, title } = store.requireSession();
  const last = inputs.lastPlaced(conversationId)?.status ?? 'done';
  const ended = last === 'done' ? 'completed' : last;
  const state = owesReport ? 'running' : ended;
  const { cost, totalTokens } = transcript.usage();
  const said = store.activity().preview;

  return [
    `${id} ("${title}"): ${state}`,
    `Cost so far: $${cost.total.toFixed(2)}, ${totalTokens} tokens`,
    ...(said ? [`Last message: ${said}`] : []),
  ].join('\n');
}

export const taskTools = (host: ToolHost) => [
  defineTool({
    name: 'task_status',
    description:
      'Read how your subagents are doing, or one of them, without waiting. Their reports come to you by themselves, so use this only to look in between.',
    parameters: z.object({ session: SessionId.optional() }),
    replay: 'safe',
    execute({ session }) {
      const asked = session ? [ownSubagent(host, session)] : subagents(host.store.db, host.store.id);

      return text(asked.map((child) => status(host, child)).join('\n\n') || 'You have no subagents.');
    },
  }),
  defineTool({
    name: 'task_cancel',
    description:
      'Stop a subagent, and its commands that went on after bash returned. What it started in the background goes on. It keeps its session and its work, sends no report, and goes on if you send it a message.',
    parameters: z.object({ session: SessionId }),
    replay: 'safe',
    execute({ session }) {
      const child = ownSubagent(host, session);
      host.store.transaction(() => host.threads.stop(child.id));

      return text(`Subagent ${child.id} is stopped.${leftBehind(host.store.db, child)}`);
    },
  }),
];

/**
 * The models that a subagent can run at. They aren't in the text of `delegate_task`: the list changes with a provider or a
 * key, and each change would cost every open chat its cache.
 */
export const modelTool = (host: Paying & Pick<ToolHost, 'modelLists'>) =>
  defineTool({
    name: 'model_list',
    description:
      'List the models that a subagent can run at with `delegate_task`, from cheap to dear: those of the provider that pays for you, or of another one that the user pays for.',
    parameters: z.object({ provider: ModelProvider.optional().describe('Leave out for your own') }),
    replay: 'safe',
    async execute({ provider = ownModel(host).provider }) {
      needPayer(host, provider);
      const others = ModelProvider.options.filter(
        (one) => one !== provider && host.credentials.modelStatus(one).configured,
      );
      const models = (await host.modelLists.of(provider)).toSorted((one, other) => one.cost.output - other.cost.output);

      return text(
        [
          'Name, dollars for a million tokens in and out, efforts:',
          ...models.map(
            (model) =>
              `${provider}/${model.id}: ${model.cost.input}, ${model.cost.output}, ${effortsOf(model).join(' ')}`,
          ),
          ...(others.length > 0 ? [`The user also pays for these providers: ${others.join(', ')}`] : []),
        ].join('\n'),
      );
    },
  });

/** The tools for the chats an agent may see, its own among them. */
export const threadTools = (host: Pick<ToolHost, 'store' | 'transcript' | 'threads'>): Tool[] => [
  defineTool({
    name: 'thread_list',
    description:
      'List the other sessions you can read, newest first: the one that made you, your subagents, and the sessions on the same repository.',
    parameters: z.object({}),
    replay: 'safe',
    execute() {
      const { db, id } = host.store;
      const parent = thread(db, id)?.parent;

      const lines = visible(db, id, LISTED).flatMap((other) => {
        const found = thread(db, other);

        if (!found) return [];
        const { run, updatedAt } = new SessionStore(db, other).activity();
        const above = parent === other ? ', made you' : '';
        const place = found.parent === id ? ', your subagent' : above;

        return [`${titled(host, other)}: ${found.role}${place}, ${run.kind}, last active ${updatedAt}`];
      });

      return text(lines.join('\n') || 'There are no other sessions you can see.');
    },
  }),
  defineTool({
    name: 'thread_read',
    description:
      'Read messages of a session: your own, also from before a summary, or another from `thread_list`. `search` finds messages that hold a text, newest first; `entry` gives one of them in full; without either you get the newest. Read your own only for an exact detail you no longer have, not to load the history again.',
    parameters: z.object({
      session: SessionId.optional().describe('Leave out for your own'),
      search: z.string().trim().min(2).max(200).optional(),
      entry: z.int().positive().optional().describe('The number of a message'),
      offset: z.int().nonnegative().default(0).describe('Where to go on in a long message'),
      before: z.int().positive().optional().describe('Only messages older than this number'),
    }),
    replay: 'safe',
    execute({ session = host.store.id, search, entry, offset, before }) {
      const { db, id } = host.store;
      const isOwn = session === id;

      if (!isOwn && !sees(db, id, session)) throw new Error(`There is no session ${session}`);
      const secrets = host.threads.secrets(session);
      const conversation = new SessionStore(db, session).requireSession().conversationId;
      const source = { transcript: new Transcript(db, session, () => secrets), conversation, isOwn, secrets };

      if (search !== undefined) return { output: findInHistory(source, search), isWhole: true };
      if (entry === undefined) return { output: newestHistory(source, before), isWhole: true };
      const read = readEntry(source, entry, offset);

      return read === undefined ? text(`There is no message ${entry}`, true) : { output: read, isWhole: true };
    },
  }),
  defineTool({
    name: 'thread_send',
    description:
      'Send a message to another session from `thread_list`; a subagent only to the one that made it. Its agent reads it as coming from yours, and starts again if it had stopped. Answers come to you as a message. A `steer` reaches an agent that is working at its next step, a `followUp` when it is done.',
    parameters: z.object({
      session: SessionId,
      message: z.string().trim().min(1).max(50_000),
      mode: z.enum(['steer', 'followUp']).default('steer'),
    }),
    replay: 'safe',
    execute({ session, message, mode }, { ref }) {
      const { db, id } = host.store;

      if (!sees(db, id, session)) throw new Error(`There is no session ${session}`);
      if (!writesTo(db, id, session))
        throw new Error(
          'A subagent writes only to the agent that made it. Tell that agent what you need from the session',
        );
      if (new SessionStore(db, session).session()?.archivedAt) throw new Error('The user has archived that session');
      allowSending(host);
      const operationId = operationOf('message', ref);
      const to = thread(db, session);
      const startsHere = to?.parent === id && to.role === SUBAGENT && !to.owesReport;
      if (startsHere && !isSent(db, operationId)) allowSubagent(db, id);
      send(db, { operationId, from: id, to: session, mode, said: fromAgent(db, id, message), call: null });
      host.threads.arrived(session);

      return text(`Sent to ${titled(host, session)}.`);
    },
  }),
];
