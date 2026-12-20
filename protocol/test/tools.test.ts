/**
 * Path: protocol/test/tools.test.ts
 * Used by: bun run test.
 * Purpose: Contract tests for command transport, command records and tool projection.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ATTACHMENT_LIMITS } from '../src/attachments.ts';
import { CommandRecord, Entry, ToolOutcome } from '../src/index.ts';
import { NativeContent, NativeLive, NativeToolResult, NativeUserMessage } from '../src/native.ts';
import { CommandOperation, FileContent, ShellInput, ShellProgress } from '../src/tools.ts';

const identity = {
  workspaceId: 'fa879d6e-bd71-48df-a621-f070c8df45da',
  operationId: 'fa879d6e-bd71-48df-a621-f070c8df45db',
};

test('shell transport has no default time limit; a timeout is optional and only sane values pass', () => {
  assert.ok(ShellInput.safeParse({ command: 'pwd', cwd: '/workspace' }).success);
  assert.ok(ShellInput.safeParse({ command: 'pwd', cwd: '/workspace', timeoutSeconds: 7200 }).success);

  for (const timeoutSeconds of [0, -1, 2_000_001]) {
    assert.equal(ShellInput.safeParse({ command: 'pwd', cwd: '/workspace', timeoutSeconds }).success, false);
  }

  assert.equal(FileContent.safeParse({ content: 'x'.repeat(400_001) }).success, false);
});

test('remote progress and persisted intent retain identity, bounded output and confirmed termination', () => {
  const running = {
    kind: 'running',
    identity,
    heartbeat: 1,
    output: 'partial',
    outputBytes: 7,
    outputNewlines: 0,
    droppedEndsWithNewline: false,
  };

  const { heartbeat: _, ...finished } = running;
  assert.ok(ShellProgress.safeParse(running).success);
  assert.ok(ShellProgress.safeParse({ ...finished, kind: 'exited', exitCode: 143, termination: 'cancelled' }).success);
  assert.equal(
    ShellProgress.safeParse({ ...finished, kind: 'exited', exitCode: null, termination: 'exit' }).success,
    false,
  );
  assert.equal(ShellProgress.safeParse({ ...running, output: 'x'.repeat(64_001) }).success, false);
  assert.ok(
    CommandOperation.safeParse({
      record: {
        kind: 'prepared',
        identity,
        stop: null,
        heartbeat: 0,
        lastSeenAt: 0,
        output: '',
        outputBytes: 0,
      },
      nativeTaskId: 1,
      toolCallId: 'tool-1',
      messageOperationId: identity.operationId,
      runId: identity.workspaceId,
      intent: '{"command":"pwd"}',
    }).success,
  );
});

test('terminal commands cannot carry a cancellation request or liveness', () => {
  const output = { output: '', outputBytes: 0 };
  const endedAt = '2026-12-20T00:00:00.000Z';

  for (const terminal of [
    { kind: 'exited', exitCode: 0, termination: 'exit', stoppedBy: null, endedAt, ...output },
    { kind: 'lost', cause: 'silent', reason: 'Supervisor stopped', endedAt, ...output },
    { kind: 'not_started', reason: 'Cancelled before dispatch', endedAt },
  ]) {
    assert.ok(CommandRecord.safeParse({ ...terminal, identity }).success);
    assert.equal(CommandRecord.safeParse({ ...terminal, identity, stop: 'user' }).success, false);
    assert.equal(CommandRecord.safeParse({ ...terminal, identity, heartbeat: 1 }).success, false);
  }
});

test('tool call arguments are native values inside assistant content', () => {
  const content = NativeContent.parse([
    { type: 'text', text: 'Working' },
    { type: 'toolCall', id: 'call-A', name: 'codemode', arguments: { code: 'return 1' } },
  ]);

  assert.deepEqual(content[1], {
    kind: 'tool_call',
    toolCallId: 'call-A',
    name: 'codemode',
    arguments: { code: 'return 1' },
  });
});

test('redacted reasoning projects as a thought with no text, in committed and live content alike', () => {
  const content = NativeContent.parse([
    { type: 'thinking', thinking: '[Reasoning redacted]', redacted: true },
    { type: 'thinking', thinking: 'Check the proxy first.[Reasoning redacted]' },
    { type: 'thinking', thinking: '  Keep  this  as written.  ' },
  ]);

  assert.deepEqual(content, [
    { kind: 'reasoning', text: '' },
    { kind: 'reasoning', text: 'Check the proxy first.' },
    { kind: 'reasoning', text: '  Keep  this  as written.  ' },
  ]);

  const live = NativeLive.parse({
    generation: {
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '[Reasoning redacted]' }], timestamp: 1 },
    },
  });

  assert.deepEqual(live.generation?.message?.content, [{ kind: 'reasoning', text: '' }]);
});

test('history can report unavailable arguments/results without inventing empty objects or success', () => {
  const entry = Entry.parse({
    id: '21',
    createdAt: '2026-10-29T12:00:00Z',
    kind: 'tool',
    toolCallId: 'call-A',
    name: 'read',
    arguments: null,
    outcome: { kind: 'succeeded', output: 'contents' },
  });

  assert.ok(entry.kind === 'tool');
  assert.equal(entry.arguments, null);
  assert.ok(ToolOutcome.safeParse({ kind: 'succeeded', output: null }).success);
  assert.equal(ToolOutcome.safeParse({ kind: 'uncertain', output: 'partial' }).success, false);
});

test('a tool name over the protocol cap projects as unrecognized instead of throwing', () => {
  const name = 'x'.repeat(300);

  const content = NativeContent.safeParse([
    { type: 'text', text: 'hi' },
    { type: 'toolCall', id: 'call-A', name, arguments: {} },
  ]);

  assert.deepEqual(content.data, [{ kind: 'text', text: 'hi' }]);

  const result = NativeToolResult.safeParse({
    role: 'toolResult',
    toolCallId: 'call-A',
    toolName: name,
    content: 'nope',
    isError: true,
    timestamp: 1,
  });

  assert.equal(result.success, false);
});

test('content the server does not recognise is dropped, never a parse failure', () => {
  const blocks = [null, 42, 'loose', { text: 'no type' }, { type: 'mystery' }, { type: 'text', text: 5 }];

  assert.deepEqual(NativeContent.parse([...blocks, { type: 'text', text: 'kept' }]), [{ kind: 'text', text: 'kept' }]);

  for (const content of [null, undefined, 7, { type: 'text', text: 'not in an array' }]) {
    assert.deepEqual(NativeContent.parse(content), []);
  }
});

test("Pi's image content projects only through the attachments its entry names, never as its bytes", () => {
  const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };

  assert.deepEqual(NativeContent.parse([{ type: 'text', text: 'look' }, image]), [{ kind: 'text', text: 'look' }]);

  const attachment = { id: identity.operationId, mediaType: 'image/png' };
  const operationId = identity.operationId;
  assert.deepEqual(NativeUserMessage.parse({ attachments: [attachment] }), { attachments: [attachment] });
  assert.deepEqual(NativeUserMessage.parse({ operationId }), { operationId, attachments: [] });
  assert.equal(
    NativeUserMessage.safeParse({ attachments: Array(ATTACHMENT_LIMITS.perMessage + 1).fill(attachment) }).success,
    false,
  );
  assert.equal(
    NativeUserMessage.safeParse({ attachments: [{ ...attachment, mediaType: 'text/plain' }] }).success,
    false,
  );
});
