/**
 * Path: server/src/tools/todo.ts
 * Used by: server/src/sessions/projection.ts, server/src/tools/registry.ts.
 * Purpose: The todo tool: a per-conversation task list in a Pi document, with the status machine and dependency rules of the Pi package. A subagent shares its parent's list.
 */

import { Todo, TODO_LIMITS, TodoStatus } from '@cloud-swe/protocol/interaction';
import type { StoredSession } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { StringEnum, type Static, Type } from '@earendil-works/pi-ai';
import { type ConversationId, defineDoc, defineTool, type Harness } from '@earendil-works/pi-durable';

import { requireSession, threadById, threadOfConversation } from '../thread-store.ts';
import { text } from '../tool-result.ts';

// A deleted task stays as a tombstone, so older `blockedBy` references still resolve. A task saved before owners has none.
type Task = Omit<Todo, 'status' | 'owner'> & { status: TodoStatus | 'deleted'; owner?: string };

type TodoState = { tasks: Task[]; nextId: number };

// Rewindable and copied as of the fork entry, so the list follows the conversation like the package's branch replay.
const TodoDoc = defineDoc<TodoState>({
  kind: 'cloud-swe.todos',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ tasks: [], nextId: 1 }),
  checkpointWhen: () => false,
});

const ACTIONS = ['create', 'update', 'list', 'get', 'delete', 'clear'] as const;
const STATUSES = [...TodoStatus.options, 'deleted'] as const;

const parameters = Type.Object({
  action: StringEnum(ACTIONS),
  id: Type.Optional(Type.Integer({ minimum: 1 })),
  subject: Type.Optional(Type.String({ maxLength: TODO_LIMITS.subject })),
  description: Type.Optional(Type.String({ maxLength: TODO_LIMITS.description })),
  activeForm: Type.Optional(Type.String({ maxLength: TODO_LIMITS.activeForm })),
  owner: Type.Optional(Type.String({ minLength: 1, maxLength: TODO_LIMITS.owner })),
  status: Type.Optional(StringEnum(STATUSES)),
  blockedBy: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: TODO_LIMITS.tasks })),
  addBlockedBy: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: TODO_LIMITS.tasks })),
  removeBlockedBy: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: TODO_LIMITS.tasks })),
});

type Action = Static<typeof parameters>;

type Applied = { state: TodoState; message: string } | { error: string };

const ALLOWED: Record<Task['status'], readonly Task['status'][]> = {
  pending: ['in_progress', 'completed', 'deleted'],
  in_progress: ['pending', 'completed', 'deleted'],
  completed: ['deleted'],
  deleted: [],
};

const row = (task: Task) => {
  const active = task.status === 'in_progress' && task.activeForm ? ` (${task.activeForm})` : '';
  const blocked = task.blockedBy.length > 0 ? ` ⛓ ${task.blockedBy.map((id) => `#${id}`).join(',')}` : '';
  const owner = task.owner ? ` @${task.owner}` : '';

  return `[${task.status}] #${task.id} ${task.subject}${active}${owner}${blocked}`;
};

/** Whether `start` reaches `target` by following `blockedBy` edges. */
function reaches(tasks: readonly Task[], start: number, target: number): boolean {
  const seen = new Set<number>();
  const stack = [start];

  while (stack.length > 0) {
    const id = stack.pop();

    if (id === target) return true;

    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    stack.push(...(tasks.find((task) => task.id === id)?.blockedBy ?? []));
  }

  return false;
}

function missingDependency(tasks: readonly Task[], label: string, ids: readonly number[]): string | undefined {
  for (const id of ids) {
    const task = tasks.find((candidate) => candidate.id === id);

    if (!task) return `${label}: #${id} not found`;

    if (task.status === 'deleted') return `${label}: #${id} is deleted`;
  }

  return undefined;
}

/** The optional text fields `args` sets; one it leaves out stays as it is. */
function optionalFields(args: Action): Pick<Task, 'description' | 'activeForm' | 'owner'> {
  const fields: Pick<Task, 'description' | 'activeForm' | 'owner'> = {};

  if (args.description !== undefined) fields.description = args.description;

  if (args.activeForm !== undefined) fields.activeForm = args.activeForm;

  if (args.owner !== undefined) fields.owner = args.owner;

  return fields;
}

function update(state: TodoState, args: Action, task: Task): Applied {
  const { addBlockedBy = [], removeBlockedBy = [] } = args;
  const mutable = [args.subject, args.description, args.activeForm, args.owner, args.status];

  if (mutable.every((field) => field === undefined) && addBlockedBy.length + removeBlockedBy.length === 0) {
    return {
      error:
        'update requires at least one mutable field: subject, description, activeForm, status, owner, addBlockedBy, or removeBlockedBy',
    };
  }

  if (args.subject !== undefined && args.subject.trim() === '') return { error: 'subject must not be blank' };

  if (args.status && args.status !== task.status && !ALLOWED[task.status].includes(args.status))
    return { error: `illegal transition ${task.status} → ${args.status}` };

  if (addBlockedBy.includes(task.id)) return { error: `cannot block #${task.id} on itself` };
  const missing = missingDependency(state.tasks, 'addBlockedBy', addBlockedBy);

  if (missing) return { error: missing };

  if (addBlockedBy.some((id) => reaches(state.tasks, id, task.id)))
    return { error: 'addBlockedBy would create a cycle in the blockedBy graph' };

  const blockedBy = [...new Set([...task.blockedBy, ...addBlockedBy])].filter((id) => !removeBlockedBy.includes(id));

  const next: Task = { ...task, blockedBy, ...optionalFields(args) };

  if (args.subject !== undefined) next.subject = args.subject;

  if (args.status !== undefined) next.status = args.status;

  if (JSON.stringify(next) === JSON.stringify(task)) {
    return {
      state,
      message: `No change: #${task.id} already matches the requested values (status: ${task.status})`,
    };
  }

  const change = next.status === task.status ? '' : ` (${task.status} → ${next.status})`;

  return {
    state: { ...state, tasks: state.tasks.map((candidate) => (candidate.id === task.id ? next : candidate)) },
    message: `Updated #${task.id}${change}`,
  };
}

/** The live tasks, with references to deleted ones dropped. */
function withoutTombstones(tasks: readonly Task[]): Task[] {
  const deleted = new Set(tasks.flatMap((task) => (task.status === 'deleted' ? [task.id] : [])));

  return tasks.flatMap((task) =>
    deleted.has(task.id) ? [] : [{ ...task, blockedBy: task.blockedBy.filter((id) => !deleted.has(id)) }],
  );
}

/** Pure: a rejected call leaves the list untouched. */
export function applyTodo(state: TodoState, args: Action): Applied {
  const { tasks } = state;

  if (args.action === 'list') {
    const shown = tasks.filter((task) => (args.status ? task.status === args.status : task.status !== 'deleted'));

    return { state, message: shown.map((task) => row(task)).join('\n') || 'No tasks' };
  }

  if (args.action === 'clear') {
    return { state: { tasks: [], nextId: 1 }, message: `Cleared ${tasks.length} tasks` };
  }

  if (args.action === 'create') {
    if (!args.subject?.trim()) return { error: 'subject required for create' };

    // Only live tasks count toward the cap: a full list makes room by dropping its tombstones.
    const kept = tasks.length < TODO_LIMITS.tasks ? tasks : withoutTombstones(tasks);

    if (kept.length >= TODO_LIMITS.tasks) return { error: `The list is full (${TODO_LIMITS.tasks}); clear it first` };
    const blockedBy = [...new Set(args.blockedBy ?? [])];
    const missing = missingDependency(kept, 'blockedBy', blockedBy);

    if (missing) return { error: missing };

    const task: Task = {
      id: state.nextId,
      subject: args.subject,
      status: 'pending',
      blockedBy,
      ...optionalFields(args),
    };

    return {
      state: { tasks: [...kept, task], nextId: state.nextId + 1 },
      message: `Created #${task.id}: ${task.subject} (pending)`,
    };
  }

  if (args.id === undefined) return { error: `id required for ${args.action}` };
  const task = tasks.find((candidate) => candidate.id === args.id);

  if (!task) return { error: `#${args.id} not found` };

  if (args.action === 'get') {
    const blocks = tasks.filter((other) => other.blockedBy.includes(task.id)).map((other) => `#${other.id}`);

    return {
      state,
      message: [
        row(task),
        ...(task.description ? [task.description] : []),
        ...(blocks.length > 0 ? [`blocks: ${blocks.join(',')}`] : []),
      ].join('\n'),
    };
  }

  if (args.action === 'update') return update(state, args, task);

  if (task.status === 'deleted') return { error: `#${task.id} is already deleted` };

  return {
    state: {
      ...state,
      tasks: tasks.map((candidate) => (candidate.id === task.id ? { ...task, status: 'deleted' } : candidate)),
    },
    message: `Deleted #${task.id}: ${task.subject}`,
  };
}

// SAFETY: a stored conversation ID is Pi's own decimal spelling of one (sessions/pi.ts).
const piConversation = (id: string) => Number(id) as ConversationId;

/**
 * The conversation whose list a conversation's thread uses: a subagent's parent's active one, which workers and their
 * orchestrator share; any other conversation's own.
 */
export function todoConversation(session: StoredSession, conversationId: string): string {
  const thread = threadOfConversation(session, conversationId);
  const parent = thread.kind === 'subagent' ? threadById(session, thread.parentThreadId ?? '') : undefined;

  return parent?.conversationId ?? conversationId;
}

/** A worker's create, and its update that changes anything, is assigned to it unless the call names an owner. */
function assigned(args: Action, name: string | null): Action {
  if (name === null || args.owner !== undefined) return args;
  const { action, id: _id, ...fields } = args;

  const changes = Object.values(fields).some(
    (value) => value !== undefined && (!Array.isArray(value) || value.length > 0),
  );

  return action === 'create' || (action === 'update' && changes) ? { ...args, owner: name } : args;
}

/** `host.changed` wakes every stream: a worker's change is on another conversation than the one its client watches. */
export function todoTool(host: { storage: DurableObjectStorage; changed: () => void }) {
  return defineTool({
    name: 'todo',
    description: `Keep a task list the user can see. Actions: create, update, list, get, delete, clear.

- Use it for work with 3 or more steps, when the user gives you a list of tasks, or right after new instructions. Skip it for a single trivial task or a purely conversational request.
- Mark a task in_progress before starting it and completed as soon as it is done; never batch completions. Keep exactly one task in_progress.
- Never mark a task completed while tests fail, the work is partial or errors are unresolved. Keep it in_progress and create a new task for the blocker.
- Change a status with update, for example {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}.
- Use blockedBy on create, and addBlockedBy or removeBlockedBy on update; they merge, so do not resend the whole list. Cycles are rejected.
- A subject is short and imperative; description holds detail; activeForm is the present-continuous label shown while in progress; owner names the agent the task is assigned to.
- list hides deleted tasks; pass status to filter by one status.`,
    parameters,
    async execute(args, api, context) {
      const session = await requireSession(host.storage);
      const caller = threadOfConversation(session, String(api.conversationId));
      const target = todoConversation(session, String(api.conversationId));

      const result = await api.commit(async (tx) => {
        const doc = await tx.doc(TodoDoc, piConversation(target));
        // SAFETY: a copy of the document, which only this file writes. A draft does not outlive its transaction.
        const applied = applyTodo(JSON.parse(JSON.stringify(doc)) as TodoState, assigned(args, caller.name));

        if ('error' in applied) return text(`Error: ${applied.error}`, true);
        doc.tasks = applied.state.tasks;
        doc.nextId = applied.state.nextId;

        return text(applied.message);
      }, context);

      if (session.threads.length > 1) host.changed();

      return result;
    },
  });
}

/** The list as clients see it, without tombstones or references to them. */
export async function readTodos(harness: Pick<Harness, 'snapshot'>, conversationId: ConversationId): Promise<Todo[]> {
  const state = await harness.snapshot(TodoDoc, conversationId, BG);

  return Todo.array().parse(withoutTombstones(state?.tasks ?? []));
}
