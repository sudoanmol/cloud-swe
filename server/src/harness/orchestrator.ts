import { setTimeout as sleep } from 'node:timers/promises';

import { ModelChoice, ModelProvider, OperationId, SessionId, SessionTitle, ThinkingEffort } from '@cloud-swe/protocol';
import { z } from 'zod';

import { fitsModel, nearestEffort } from '../account/models.ts';
import { renderMessage } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { text } from '../lib/tool-result.ts';
import type { CallRef } from './entries.ts';
import { findInHistory, newestHistory, readEntry } from './history.ts';
import { Inputs } from './inputs.ts';
import { asRead, fromAgent, named } from './said.ts';
import { SessionStore } from './session-store.ts';
import { type RunModel, Transcript } from './store.ts';
import {
  firstReport,
  isBelow,
  isScout,
  sees,
  send,
  silenced,
  subagents,
  type Thread,
  thread,
  visible,
  writesTo,
} from './threads.ts';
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

/** The model a subagent or a script's question runs at: the agent's own, unless the call names another. */
export function modelFor(
  host: Pick<ToolHost, 'store' | 'transcript' | 'credentials'>,
  asked: { model?: string; effort?: ThinkingEffort },
): RunModel {
  const own = host.transcript.requireConversation(host.store.requireSession().conversationId).model;
  const choice = ModelProvider.options
    .map((provider) => ModelChoice.safeParse({ provider, id: asked.model ?? own.id }).data)
    .find((found) => found !== undefined);

  if (!choice) throw new Error(`There is no model ${asked.model}`);

  if (!host.credentials.modelStatus(choice.provider).configured)
    throw new Error(`The user has no key for ${choice.provider}, so ${choice.id} can't run`);

  if (asked.effort && !fitsModel({ ...choice, effort: asked.effort }))
    throw new Error(`${choice.id} doesn't take the effort ${asked.effort}`);

  return { ...choice, effort: asked.effort ?? nearestEffort(choice, own.effort) };
}

/** Waits for a subagent's first report. It has none to give once its task was closed. */
async function awaitReport(host: ToolHost, child: string, signal: AbortSignal): Promise<string> {
  const { db } = host.store;

  for (;;) {
    const report = firstReport(db, child);

    if (report) return asRead(report);
    if (!thread(db, child)?.owesReport) return `Subagent ${child} was stopped before it reported.`;
    await sleep(REPORT_POLL_MS, undefined, { signal });
  }
}

const SCOUTS = `With \`isolation\` \`shared_readonly\` it starts at once and looks at your sandbox as it is, uncommitted changes included, but only with \`read\`, \`grep\`, \`glob\` and the web: it changes nothing and runs nothing. Use that to find something out, or for a review, for which you first write the diff to a file.`;
const WORKERS = `With \`sandbox\` it can work as you do, in a sandbox of its own that starts from your last commit in your base repository. It doesn't get changes in your repositories that you haven't committed, so commit first what it needs, and take its commits with \`pull_subagent_commits\`.`;

const delegateTool = (host: ToolHost, scoutsOnly: boolean) =>
  defineTool({
    name: 'delegate_task',
    description: `Give a task to a subagent: an agent like you, in a session of its own. ${scoutsOnly ? SCOUTS : `${WORKERS} ${SCOUTS}`} Use one for a piece of work that stands on its own and takes many steps, or for several at once. Do small things yourself: a subagent costs a whole conversation, and knows only what \`task\` says, so give it the goal, what you already know, the files that matter, and what to report.

It works beside you and its report comes to you as a message, also after you ended your turn, so don't wait or ask for it. With \`wait\` this call returns the report instead. Read its state with \`task_status\`.`,
    parameters: z.object({
      title: SessionTitle.describe('A few words that name the task'),
      task: z.string().trim().min(1).max(50_000),
      isolation: scoutsOnly
        ? z.literal('shared_readonly').default('shared_readonly')
        : z.enum(['sandbox', 'shared_readonly']).default('sandbox'),
      wait: z.boolean().default(false).describe('Return only when it is done, with its report'),
      model: z.string().optional().describe('Model ID, when the user asked for another than yours'),
      effort: ThinkingEffort.optional(),
    }),
    replay: 'safe',
    async execute({ title, task, isolation, wait, ...asked }, { ref, signal }) {
      const operationId = operationOf('task', ref);
      const call = wait ? ref : null;
      const made = await host.threads.delegate(host.store.id, {
        operationId,
        title,
        isScout: isolation === 'shared_readonly',
        text: task,
        model: () => modelFor(host, asked),
        call,
        signal,
      });

      if (!made.ok) return text(renderMessage(made.code, made.params), true);
      const { id, isPartial } = made.value;
      const missing = isPartial ? "\n\nIt didn't get your uncommitted changes." : '';

      if (!wait) return text(`Subagent ${id} ("${title}") is working on it. Its report will come to you.${missing}`);

      return text(`${await awaitReport(host, id, signal)}${missing}`);
    },
  });

/** One of the chat's own subagents, or of theirs. */
export function ownSubagent({ store }: ToolHost, id: string): Thread {
  const found = thread(store.db, id);

  if (!found || !isBelow(store.db, id, store.id)) throw new Error(`You have no subagent ${id}`);

  return found;
}

/** Where a subagent's task stands, what it said last and what it has cost. */
function status(host: ToolHost, { id, role, owesReport }: Thread): string {
  const { db } = host.store;
  const store = new SessionStore(db, id);
  const transcript = new Transcript(db, id, () => []);
  const inputs = new Inputs(db, id, transcript);
  const { conversationId, title } = store.requireSession();
  const isWaiting = inputs.running(conversationId).length === 0 && subagents(db, id).some((child) => child.owesReport);
  const last = inputs.lastPlaced(conversationId)?.status ?? 'done';
  const ended = last === 'done' ? 'completed' : last;
  const working = isWaiting ? 'waiting_for_children' : 'running';
  const state = owesReport ? working : ended;
  const { cost, totalTokens } = transcript.usage();
  const said = store.activity().preview;

  return [
    `${id} ("${title}"), ${role}: ${state}`,
    `Cost so far: $${cost.total.toFixed(2)}, ${totalTokens} tokens`,
    ...(said ? [`Last message: ${said}`] : []),
  ].join('\n');
}

const taskTools = (host: ToolHost) => [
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
      'Stop a subagent, and its own subagents. It keeps its session and its work, sends no report, and goes on if you send it a message.',
    parameters: z.object({ session: SessionId }),
    replay: 'safe',
    execute({ session }) {
      const { id } = ownSubagent(host, session);
      host.store.transaction(() => host.threads.stop(id));

      return text(`Subagent ${id} is stopped.`);
    },
  }),
];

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
      'Send a message to another session from `thread_list`; a subagent only to the one that made it and to its own subagents. Its agent reads it as coming from yours, and starts again if it had stopped. Answers come to you as a message. A `steer` reaches an agent that is working at its next step, a `followUp` when it is done.',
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
          'A subagent writes only to the agent that made it and to its own subagents. Tell the agent that made you what you need from that session',
        );
      if (new SessionStore(db, session).session()?.archivedAt) throw new Error('The user has archived that session');
      allowSending(host);
      const operationId = operationOf('message', ref);
      send(db, { operationId, from: id, to: session, mode, said: fromAgent(db, id, message), call: null });
      host.threads.arrived(session);

      return text(`Sent to ${titled(host, session)}.`);
    },
  }),
];

/** Whether the chat was made by another. One that is only being made is a person's: a subagent's row comes first. */
export const isSubagent = ({ store }: Pick<ToolHost, 'store'>) => (thread(store.db, store.id)?.depth ?? 0) > 0;

/** What the agent of a chat gets to work with others. A subagent's own subagents are scouts, and a scout has none. */
export const orchestrationTools = (host: ToolHost): Tool[] => [
  ...(isScout(host.store) ? [] : [delegateTool(host, isSubagent(host)), ...taskTools(host)]),
  ...threadTools(host),
];
