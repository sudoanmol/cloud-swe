import assert from 'node:assert/strict';
import test from 'node:test';

import { Entry, ToolOutcome } from '@cloud-swe/protocol';

import { StoredModelCredential } from '../src/account/credentials.ts';
import { GitIdentity } from '../src/account/github.ts';
import { CommandOperation } from '../src/commands/records.ts';
import { CommandRecord } from '../src/commands/state.ts';
import { ShellInput, ShellProgress } from '../src/commands/supervisor.ts';
import { CancelOperation, StoredSession } from '../src/harness/session-store.ts';
import { FileContent } from '../src/sandboxes/provider.ts';
import { WorkspaceEntry } from '../src/sandboxes/store.ts';
import { summaryView } from '../src/sessions/list.ts';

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
        stoppedBy: null,
        heartbeat: 0,
        lastSeenAt: 0,
        output: '',
        outputBytes: 0,
      },
      call: { entryId: 1, callId: 'tool-1' },
      messageOperationId: identity.operationId,
      runId: identity.workspaceId,
      startedAt: new Date().toISOString(),
      intent: '{"command":"pwd"}',
      handedOver: false,
    }).success,
  );
});

test('terminal commands cannot carry liveness', () => {
  const output = { output: '', outputBytes: 0 };

  for (const terminal of [
    { kind: 'exited', exitCode: 0, termination: 'exit', stoppedBy: null, ...output },
    { kind: 'lost', cause: 'silent', stoppedBy: null, ...output },
  ]) {
    assert.ok(CommandRecord.safeParse({ ...terminal, identity }).success);
    assert.equal(CommandRecord.safeParse({ ...terminal, identity, heartbeat: 1 }).success, false);
  }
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

test('cancellation intents bind a receipt to a run and its messages', () => {
  const operation = {
    request: { operationId: id, runId: id },
    messageOperationIds: [id],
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
  assert.equal(CancelOperation.safeParse({ ...operation, messageOperationIds: [] }).success, false);
  assert.equal(
    CancelOperation.safeParse({ ...operation, receipt: { ...operation.receipt, action: 'submit_message' } }).success,
    false,
  );
});

test('a list row takes its repository name from the base repository', () => {
  const stored = StoredSession.parse({
    id,
    conversationId: 1,
    workspace: { id },
    worktree: null,
    environment: null,
    title: null,
    titleFrom: null,
    settledAt: null,
    createdAt: now,
  });

  const row = (baseUrl: string | null) => {
    const others = ['https://github.com/octo/tools', ...(baseUrl === null ? [] : [baseUrl])];
    const repos = others.map((url) => ({ url, path: 'checkout' }));
    const activity = { preview: null, run: { kind: 'idle' }, openRequests: 0, updatedAt: now };

    return summaryView(stored, null, { baseUrl, repos }, activity).baseRepo;
  };

  assert.deepEqual(row('https://github.com/octo/hello'), {
    url: 'https://github.com/octo/hello',
    name: 'octo/hello',
  });
  assert.equal(row('https://gitlab.com/group/repo')?.name, 'gitlab.com/group/repo');
  assert.equal(row(null), null);
});

test('a stored sandbox names its backend and a state it can be in', () => {
  const binding = { id, sessionId: id, provider: 'boat', sandboxId: 'sandbox-1' };
  const entry = { ...binding, state: 'stopped', lastActiveAt: '2026-10-30T00:00:00.000Z' };
  assert.ok(WorkspaceEntry.safeParse(entry).success);
  assert.equal(WorkspaceEntry.safeParse({ ...entry, provider: 'other' }).success, false);
  assert.equal(WorkspaceEntry.safeParse({ ...entry, sandboxId: '' }).success, false);
  assert.equal(WorkspaceEntry.safeParse({ ...entry, state: 'starting' }).success, false, 'starting is never stored');
});

test('a command with no known outcome is stored as uncertain, never as exited', () => {
  const identity = { workspaceId: id, operationId: id };
  const open = { identity, stoppedBy: null, heartbeat: 0, lastSeenAt: 0, output: '', outputBytes: 0 };
  assert.ok(CommandRecord.safeParse({ ...open, kind: 'uncertain' }).success);
  assert.equal(CommandRecord.safeParse({ kind: 'exited', identity, exitCode: null }).success, false);
});

test('a stored GitHub identity holds no token, and a key turned off is stored as such', () => {
  const identity = { login: 'me', name: 'Me', email: '1+me@users.noreply.github.com' };
  assert.equal(GitIdentity.safeParse({ ...identity, token: 'x' }).success, false);
  assert.ok(StoredModelCredential.safeParse({ kind: 'disabled' }).success);
});
