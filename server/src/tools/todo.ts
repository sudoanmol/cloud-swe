import { Todo, TODO_LIMITS, TodoStatus } from '@cloud-swe/protocol/interaction';
import { z } from 'zod';

import { decode, encode } from '../db/state.ts';
import type { Transcript } from '../harness/store.ts';
import { defineTool } from '../harness/tools.ts';
import { text } from '../lib/tool-result.ts';

const STATUSES = [...TodoStatus.options, 'deleted'] as const;

// A deleted task stays as a tombstone, so older `blockedBy` references still resolve.
const Task = Todo.extend({ status: z.enum(STATUSES) });

type Task = z.infer<typeof Task>;

const TodoState = z.object({ tasks: z.array(Task), nextId: z.int() });

type TodoState = z.infer<typeof TodoState>;

const Ids = z.array(z.int().min(1)).max(TODO_LIMITS.tasks).optional();

const parameters = z.object({
  action: z.enum(['create', 'update', 'list', 'get', 'delete', 'clear']),
  id: z.int().min(1).optional(),
  subject: z.string().max(TODO_LIMITS.subject).optional(),
  description: z.string().max(TODO_LIMITS.description).optional(),
  activeForm: z.string().max(TODO_LIMITS.activeForm).optional(),
  status: z.enum(STATUSES).optional(),
  blockedBy: Ids,
  addBlockedBy: Ids,
  removeBlockedBy: Ids,
});

type Action = z.output<typeof parameters>;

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

  return `[${task.status}] #${task.id} ${task.subject}${active}${blocked}`;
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

function update(state: TodoState, args: Action, task: Task): Applied {
  const { action: _action, id: _id, blockedBy: _set, addBlockedBy = [], removeBlockedBy = [], ...changes } = args;

  if (Object.keys(changes).length + addBlockedBy.length + removeBlockedBy.length === 0) {
    return {
      error:
        'update requires at least one mutable field: subject, description, activeForm, status, addBlockedBy, or removeBlockedBy',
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
  const next: Task = { ...task, ...changes, blockedBy };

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

    const task: Task = { id: state.nextId, subject: args.subject, status: 'pending', blockedBy };

    if (args.description !== undefined) task.description = args.description;

    if (args.activeForm !== undefined) task.activeForm = args.activeForm;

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

  // A tombstone only keeps old references resolving: neither update nor delete may change it.
  if (task.status === 'deleted') return { error: `#${task.id} is already deleted` };

  if (args.action === 'update') return update(state, args, task);

  return {
    state: {
      ...state,
      tasks: tasks.map((candidate) => (candidate.id === task.id ? { ...task, status: 'deleted' } : candidate)),
    },
    message: `Deleted #${task.id}: ${task.subject}`,
  };
}

function saved(transcript: Transcript, conversation: number): TodoState {
  const json = transcript.todos(conversation);

  return json === undefined ? { tasks: [], nextId: 1 } : decode(TodoState, json);
}

export const todoTool = (transcript: Transcript) =>
  defineTool({
    name: 'todo',
    description: `Keep a task list the user can see. Actions: create, update, list, get, delete, clear.

- Use it for work with 3 or more steps, when the user gives you a list of tasks, or right after new instructions. Skip it for a single trivial task or a purely conversational request.
- Mark a task in_progress before starting it and completed as soon as it is done; never batch completions. Keep exactly one task in_progress.
- Never mark a task completed while tests fail, the work is partial or errors are unresolved. Keep it in_progress and create a new task for the blocker.
- Change a status with update, for example {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}.
- Use blockedBy on create, and addBlockedBy or removeBlockedBy on update; they merge, so do not resend the whole list. Cycles are rejected.
- A subject is short and imperative; description holds detail; activeForm is the present-continuous label shown while in progress.
- list hides deleted tasks; pass status to filter by one status.`,
    parameters,
    execute(args, { conversationId }) {
      const result = applyTodo(saved(transcript, conversationId), args);

      if ('error' in result) return text(`Error: ${result.error}`, true);
      transcript.saveTodos(conversationId, encode(TodoState, result.state));

      return text(result.message);
    },
  });

/** The list as clients see it, without tombstones or references to them. */
export const readTodos = (transcript: Transcript, conversation: number): Todo[] =>
  z.array(Todo).parse(withoutTombstones(saved(transcript, conversation).tasks));
