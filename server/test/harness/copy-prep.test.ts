import assert from 'node:assert/strict';
import test from 'node:test';

import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';

import { CopyPreps } from '../../src/harness/copy-prep.ts';

const call = (name: string, args: ToolCall['arguments'] = {}): ToolCall => ({
  type: 'toolCall',
  id: crypto.randomUUID(),
  name,
  arguments: args,
});

const partial = (calls: ToolCall[]): AssistantMessage =>
  ({
    role: 'assistant',
    content: calls,
    stopReason: 'toolUse',
  }) as AssistantMessage;

function stubStart() {
  const events: string[] = [];

  const start = () => {
    events.push('start');

    return {
      bind: (batch: string) => void events.push(`bind:${batch}`),
      release: () => void events.push('release'),
    };
  };

  return { events, start };
}

test('starts once on partial sandbox delegation, binds when settled, and releases after calls finish', () => {
  const preps = new CopyPreps();
  const { events, start } = stubStart();
  const watcher = preps.watch(start);

  watcher.inspect(partial([call('delegate_task', { title: 'A', isolation: 'shared' })]));
  assert.deepEqual(events, []);

  const sandbox = call('delegate_task', { title: 'B', isolation: 'sandbox' });
  watcher.inspect(partial([sandbox]));
  watcher.inspect(partial([sandbox, call('delegate_task', { title: 'C', isolation: 'sandbox' })]));
  assert.deepEqual(events, ['start']);

  watcher.settle(42, 'toolUse', [sandbox, call('read', { path: 'a.ts' })]);
  assert.deepEqual(events, ['start', 'bind:42']);

  preps.releaseEntry(42);
  assert.deepEqual(events, ['start', 'bind:42', 'release']);
});

test('releases and ignores early save if a mutating tool call appears in the same answer', () => {
  const preps = new CopyPreps();
  const { events, start } = stubStart();
  const watcher = preps.watch(start);

  const sandbox = call('delegate_task', { title: 'A', isolation: 'sandbox' });
  watcher.inspect(partial([sandbox]));
  assert.deepEqual(events, ['start']);

  watcher.inspect(partial([sandbox, call('bash', { command: 'echo hi > file' })]));
  assert.deepEqual(events, ['start', 'release']);

  // Does not restart once invalidated in the same message.
  watcher.inspect(partial([sandbox]));
  assert.deepEqual(events, ['start', 'release']);
});

test('releases early save if the answer is cut off or does not execute tools', () => {
  const preps = new CopyPreps();
  const { events, start } = stubStart();
  const watcher = preps.watch(start);
  const sandbox = call('delegate_task', { title: 'A', isolation: 'sandbox' });

  watcher.inspect(partial([sandbox]));
  watcher.settle(7, 'length', [sandbox]);
  assert.deepEqual(events, ['start', 'release']);
});
