import assert from 'node:assert/strict';
import test from 'node:test';

import { Entry, ToolOutcome } from '@cloud-swe/protocol';
import { ATTACHMENT_LIMITS } from '@cloud-swe/protocol/attachments';

import { StoredModelCredential } from '../src/account/credentials.ts';
import { GitIdentity } from '../src/account/github.ts';
import { CommandRecord, CommandOperation } from '../src/commands/records.ts';
import { ShellInput, ShellProgress } from '../src/commands/supervisor.ts';
import { NativeContent, NativeLive, NativeToolResult, NativeUserMessage } from '../src/core/pi-records.ts';
import { CancelOperation, MessageOperation, type StoredRepo, StoredSession } from '../src/core/session-store.ts';
import { FileContent } from '../src/sandboxes/provider.ts';
import { WorkspaceEntry } from '../src/sandboxes/store.ts';
import { summaryView } from '../src/sessions/list.ts';
import { HistoryPosition } from '../src/sessions/transcript.ts';

const identity = {
  workspaceId: 'fa879d6e-bd71-48df-a621-f070c8df45da',
  operationId: 'fa879d6e-bd71-48df-a621-f070c8df45db',
};

const id = identity.workspaceId;
const now = '2026-10-29T12:00:00Z';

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
        cancelRequested: false,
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

  for (const terminal of [
    { kind: 'exited', exitCode: 0, termination: 'exit', ...output },
    { kind: 'lost', reason: 'Supervisor stopped', ...output },
  ]) {
    assert.ok(CommandRecord.safeParse({ ...terminal, identity }).success);
    assert.equal(CommandRecord.safeParse({ ...terminal, identity, cancelRequested: true }).success, false);
    assert.equal(CommandRecord.safeParse({ ...terminal, identity, heartbeat: 1 }).success, false);
  }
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

test("Pi's image content projects only through the attachments its entry names, never as its bytes", () => {
  const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };

  assert.deepEqual(NativeContent.parse([{ type: 'text', text: 'look' }, image]), [{ kind: 'text', text: 'look' }]);

  const attachment = { id: identity.operationId, mediaType: 'image/png' };
  assert.deepEqual(NativeUserMessage.parse({ attachments: [attachment] }), { attachments: [attachment] });
  assert.equal(
    NativeUserMessage.safeParse({ attachments: Array(ATTACHMENT_LIMITS.perMessage + 1).fill(attachment) }).success,
    false,
  );
  assert.equal(
    NativeUserMessage.safeParse({ attachments: [{ ...attachment, mediaType: 'text/plain' }] }).success,
    false,
  );
});

test('message intents retain the request separately from confirmed admission', () => {
  const operation = {
    request: { operationId: id, mode: 'reject', text: 'hello' },
    receipt: {
      operationId: id,
      sessionId: id,
      conversationId: '1',
      runId: id,
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: now,
    },
    state: 'prepared',
  };

  assert.ok(MessageOperation.safeParse(operation).success);
  assert.ok(MessageOperation.safeParse({ ...operation, state: 'accepted' }).success);
  assert.equal(
    MessageOperation.safeParse({ ...operation, receipt: { ...operation.receipt, action: 'cancel_run' } }).success,
    false,
  );
});

test('cancellation intents bind a receipt to a run and its native message operation', () => {
  const operation = {
    request: { operationId: id, runId: id },
    messageOperationIds: [id],
    withdrawnSystemIds: [id],
    receipt: {
      operationId: id,
      sessionId: id,
      conversationId: '1',
      runId: id,
      action: 'cancel_run',
      status: 'accepted',
      acceptedAt: now,
      restoredMessages: [],
    },
    state: 'prepared',
  };

  assert.ok(CancelOperation.safeParse(operation).success);
  assert.equal(CancelOperation.safeParse({ ...operation, withdrawnSystemIds: undefined }).success, false);
  assert.equal(CancelOperation.safeParse({ ...operation, messageOperationIds: [] }).success, false);
  assert.equal(
    CancelOperation.safeParse({ ...operation, receipt: { ...operation.receipt, action: 'submit_message' } }).success,
    false,
  );
});

test('a list row takes its repository name from the base repository', () => {
  const stored = StoredSession.parse({
    id,
    runtime: { conversationId: '1' },
    workspace: { id },
    environment: null,
    title: null,
    titleFrom: null,
    archivedAt: null,
    createdAt: now,
  });

  const row = (...repos: StoredRepo[]) =>
    summaryView(stored, repos, { preview: null, run: { kind: 'idle' }, openRequests: 0, updatedAt: now }).baseRepo;

  const repo = (url: string, base = true) => ({ url, path: 'checkout', base });

  assert.deepEqual(row(repo('https://github.com/octo/tools', false), repo('https://github.com/octo/hello')), {
    url: 'https://github.com/octo/hello',
    name: 'octo/hello',
  });
  assert.equal(row(repo('https://gitlab.com/group/repo'))?.name, 'gitlab.com/group/repo');
  assert.equal(row(), null);
});

test('a stored sandbox names its backend and a state it can be in', () => {
  const binding = { id, sessionId: id, provider: 'e2b', sandboxId: 'sandbox-1' };
  const entry = { ...binding, state: 'stopped', lastActiveAt: '2026-10-30T00:00:00.000Z' };
  assert.ok(WorkspaceEntry.safeParse(entry).success);
  assert.equal(WorkspaceEntry.safeParse({ ...entry, provider: 'other' }).success, false);
  assert.equal(WorkspaceEntry.safeParse({ ...entry, sandboxId: '' }).success, false);
  assert.equal(WorkspaceEntry.safeParse({ ...entry, state: 'starting' }).success, false, 'starting is never stored');
});

test('a command with no known outcome is stored as uncertain, never as exited', () => {
  const identity = { workspaceId: id, operationId: id };
  const open = { identity, cancelRequested: false, heartbeat: 0, lastSeenAt: 0, output: '', outputBytes: 0 };
  assert.ok(CommandRecord.safeParse({ ...open, kind: 'uncertain', reason: 'Launch receipt lost' }).success);
  assert.equal(CommandRecord.safeParse({ kind: 'exited', identity, exitCode: null }).success, false);
});

test('a history cursor names one conversation', () => {
  const sessionId = crypto.randomUUID();
  const position = { sessionId, conversationId: '1', native: { after: 42, order: 'descending' } };

  assert.ok(HistoryPosition.safeParse(position).success);
  assert.equal(HistoryPosition.safeParse({ ...position, sessionId: '1' }).success, false);
  assert.equal(HistoryPosition.safeParse({ sessionId, native: position.native }).success, false);
  assert.equal(HistoryPosition.safeParse({ ...position, native: { ...position.native, after: 0 } }).success, false);
  assert.equal(
    HistoryPosition.safeParse({ ...position, native: { ...position.native, order: 'ascending' } }).success,
    false,
  );
});

test('a stored GitHub identity holds no token, and a key turned off is stored as such', () => {
  const identity = { login: 'me', name: 'Me', email: '1+me@users.noreply.github.com' };
  assert.equal(GitIdentity.safeParse({ ...identity, token: 'x' }).success, false);
  assert.ok(StoredModelCredential.safeParse({ kind: 'disabled' }).success);
});
