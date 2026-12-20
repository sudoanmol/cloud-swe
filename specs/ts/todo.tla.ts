/**
 * Path: specs/ts/todo.tla.ts
 * Used by: TLA-ts, run by hand (see Models in AGENTS.md).
 * Purpose: Checks the todo tool's real applyTodo() against every order of calls on a list of up to three tasks.
 */

import { applyTodo } from '../../server/src/tools/todo.ts';

type Status = 'pending' | 'in_progress' | 'completed' | 'deleted';

type Id = 1 | 2 | 3;

type State = Parameters<typeof applyTodo>[0];

type Args = Parameters<typeof applyTodo>[1];

type Task = State['tasks'][number];

// Bounds: task IDs 1 to 3 (so the 100-task cap and its tombstone purge are never reached), one-ID dependency edits.
let tasks: State['tasks'] = [];
let nextId = 1;

function call(args: Args) {
  const result = applyTodo({ tasks, nextId }, args);

  if (!('state' in result)) return;
  tasks = result.state.tasks;
  nextId = result.state.nextId;
}

export const create = (on: 0 | 1 | 2) => {
  if (nextId > 3) return;
  call({ action: 'create', subject: 'task', blockedBy: on === 0 ? [] : [on] });
};

export const setStatus = (id: Id, status: Status) => call({ action: 'update', id, status });

export const rename = (id: Id) => call({ action: 'update', id, subject: 'renamed' });

export const block = (id: Id, on: Id) => call({ action: 'update', id, addBlockedBy: [on] });

export const unblock = (id: Id, on: Id) => call({ action: 'update', id, removeBlockedBy: [on] });

export const remove = (id: Id) => call({ action: 'delete', id });

export const clear = () => {
  if (tasks.length === 0) return;
  call({ action: 'clear' });
};

function reaches(start: number, target: number): boolean {
  const seen: number[] = [];
  let frontier = [start];

  while (frontier.length > 0) {
    const next: number[] = [];

    for (const id of frontier) {
      if (id === target) return true;

      if (seen.includes(id)) continue;
      seen.push(id);
      next.push(...(tasks.find((task) => task.id === id)?.blockedBy ?? []));
    }

    frontier = next;
  }

  return false;
}

/** The blockedBy graph has no cycle (the tool rejects one). */
export const acyclic = () => tasks.every((task) => task.blockedBy.every((on) => !reaches(on, task.id)));

/** Every dependency names a task the list holds, live or deleted (tombstones keep old references resolving). */
export const referencesResolve = () =>
  tasks.every((task) => task.blockedBy.every((on) => tasks.some((t) => t.id === on)));

export const uniqueIds = () => new Set(tasks.map((task) => task.id)).size === tasks.length;

/** A deleted task is a tombstone: nothing about it changes until the list is cleared. */
/** @always */
export const tombstonesStayPut = (before: { tasks: Task[] }) =>
  before.tasks.every((old) => {
    if (old.status !== 'deleted') return true;
    const now = tasks.find((task) => task.id === old.id);

    return now === undefined || JSON.stringify(now) === JSON.stringify(old);
  });

/** completed only moves on to deleted. */
/** @always */
export const completedIsFinal = (before: { tasks: Task[] }) =>
  before.tasks.every((old) => {
    if (old.status !== 'completed') return true;
    const now = tasks.find((task) => task.id === old.id);

    return now === undefined || now.status === 'completed' || now.status === 'deleted';
  });
