/**
 * Path: server/test/todo.test.ts
 * Used by: bun run test.
 * Purpose: The todo status machine, dependency rules and result strings.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyTodo } from '../src/tools/todo.ts';

type State = Parameters<typeof applyTodo>[0];

type Args = Parameters<typeof applyTodo>[1];

test('todo enforces status transitions, dependency graph rules and clear/reset behavior', () => {
  let state: State = { tasks: [], nextId: 1 };

  const ok = (args: Args) => {
    const result = applyTodo(state, args);
    assert.ok('state' in result, JSON.stringify(result));
    state = result.state;

    return result.message;
  };

  const rejected = (args: Args, pattern: RegExp) => {
    const result = applyTodo(state, args);
    assert.ok('error' in result, JSON.stringify(result));
    assert.match(result.error, pattern);
  };

  assert.match(ok({ action: 'list' }), /No tasks/);
  rejected({ action: 'create', subject: '  ' }, /subject/);
  ok({ action: 'create', subject: 'Write the parser' });
  ok({ action: 'create', subject: 'Test it', blockedBy: [1] });
  rejected({ action: 'create', subject: 'x', blockedBy: [9] }, /#9/);

  ok({ action: 'update', id: 1, status: 'in_progress', activeForm: 'parsing' });
  assert.equal(state.tasks.find((task) => task.id === 1)?.status, 'in_progress');
  assert.match(ok({ action: 'update', id: 1, status: 'in_progress' }), /No change/);
  const pending = ok({ action: 'list', status: 'pending' });
  assert.match(pending, /#2/);
  assert.doesNotMatch(pending, /^\[in_progress\]/m, 'the filter leaves other statuses out');
  assert.match(ok({ action: 'get', id: 1 }), /blocks: #2/);

  rejected({ action: 'update' }, /id/);
  rejected({ action: 'update', id: 9, status: 'pending' }, /not found/);
  rejected({ action: 'update', id: 1 }, /at least one mutable field/);
  rejected({ action: 'update', id: 1, addBlockedBy: [1] }, /itself/);
  rejected({ action: 'update', id: 1, addBlockedBy: [2] }, /cycle/);

  ok({ action: 'update', id: 1, status: 'completed' });
  rejected({ action: 'update', id: 1, status: 'in_progress' }, /illegal transition/);

  ok({ action: 'create', subject: 'Third' });
  ok({ action: 'delete', id: 3 });
  rejected({ action: 'delete', id: 3 }, /already deleted/);
  rejected({ action: 'update', id: 2, addBlockedBy: [3] }, /deleted/);
  rejected({ action: 'update', id: 3, status: 'pending' }, /already deleted/);
  assert.match(ok({ action: 'list', status: 'deleted' }), /#3/);

  ok({ action: 'update', id: 2, removeBlockedBy: [1] });
  assert.deepEqual(state.tasks.find((task) => task.id === 2)?.blockedBy, []);

  ok({ action: 'clear' });
  assert.equal(state.tasks.length, 0);
  const fresh = applyTodo(state, { action: 'create', subject: 'Fresh' });
  assert.ok('state' in fresh);
  assert.equal(fresh.state.tasks[0]?.id, 1);
});

test('only live tasks count toward the cap, and a full list drops its tombstones to make room', () => {
  let state: State = { tasks: [], nextId: 1 };

  const apply = (args: Args) => {
    const result = applyTodo(state, args);
    assert.ok('state' in result, JSON.stringify(result));
    state = result.state;
  };

  for (let index = 0; index < 100; index++) apply({ action: 'create', subject: `Task ${index + 1}` });
  assert.deepEqual(applyTodo(state, { action: 'create', subject: 'One more' }), {
    error: 'The list is full (100); clear it first',
  });

  apply({ action: 'update', id: 2, addBlockedBy: [1] });
  apply({ action: 'delete', id: 1 });
  apply({ action: 'create', subject: 'One more' });

  assert.equal(state.tasks.length, 100);
  assert.equal(
    state.tasks.some((task) => task.id === 1),
    false,
  );
  assert.deepEqual(state.tasks.find((task) => task.id === 2)?.blockedBy, [], 'no reference to the dropped task');
  assert.equal(state.tasks.at(-1)?.id, 101, 'IDs are never reused');
});

test('updating a deleted task is refused', () => {
  const created = applyTodo({ tasks: [], nextId: 1 }, { action: 'create', subject: 'Gone' });
  assert.ok('state' in created);
  const deleted = applyTodo(created.state, { action: 'delete', id: 1 });
  assert.ok('state' in deleted);

  assert.deepEqual(applyTodo(deleted.state, { action: 'update', id: 1, subject: 'Edited' }), {
    error: '#1 is already deleted',
  });
  assert.deepEqual(applyTodo(deleted.state, { action: 'update', id: 1, status: 'deleted' }), {
    error: '#1 is already deleted',
  });
});
