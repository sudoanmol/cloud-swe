import assert from 'node:assert/strict';
import test from 'node:test';

import { ATTACHMENT_LIMITS, Attachment, UploadQuery } from '../src/attachments.ts';
import { ModelCredentialStatus, SetModelCredentialRequest } from '../src/credentials.ts';
import {
  ApiError,
  CancelRunRequest,
  CancelRunResponse,
  ContentBlock,
  ConversationId,
  CreateSessionRequest,
  Entry,
  EntryId,
  OperationReceipt,
  PageQuery,
  UpdateSessionRequest,
  RunState,
  Session,
  SESSION_TITLE_LIMIT,
  sessionTitle,
  SessionTitle,
  SubmitMessageRequest,
  ToolOutcome,
} from '../src/index.ts';

const id = 'fa879d6e-bd71-48df-a621-f070c8df45da';
const now = '2026-10-29T12:00:00Z';
const attachment = { id, kind: 'file', name: 'notes.pdf', mediaType: 'application/pdf', bytes: 12 };

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const session = {
  id,
  title: null,
  activeConversationId: '1',
  model: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
  workspace: { id, state: 'running' },
  environment: null,
  run: { kind: 'idle' },
  compacting: false,
  pending: [],
  repos: [],
  questions: [],
  secretRequests: [],
  backgroundCommands: [],
  usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } },
  context: { tokens: 0, limit: 400_000, compactions: 0 },
  settledAt: null,
  createdAt: now,
  updatedAt: now,
};

test('creation rejects credentials and a client-chosen workspace', () => {
  const request = { operationId: id, model: { provider: 'anthropic', id: 'claude-sonnet-5-6' } };
  assert.ok(CreateSessionRequest.safeParse(request).success);

  for (const extra of [{ token: 'secret' }, { workspaceId: id }]) {
    assert.equal(CreateSessionRequest.safeParse({ ...request, ...extra }).success, false);
  }

  // The server fills in its default model.
  assert.deepEqual(CreateSessionRequest.parse({ operationId: id }), { operationId: id });
});

test('a session shows its sandbox state, never the sandbox ID', () => {
  assert.ok(Session.safeParse({ ...session, workspace: { ...session.workspace, state: 'deleted' } }).success);
  assert.ok(ApiError.safeParse({ error: { code: 'sandbox_too_many', message: 'Limit reached' } }).success);
  assert.equal(
    Session.safeParse({ ...session, workspace: { ...session.workspace, sandboxId: 'bx_23456789' } }).success,
    false,
  );
});

test('a session shows no engine, provider or capability internals', () => {
  assert.equal(Session.safeParse({ ...session, id: '1' }).success, false);
  assert.equal(Session.safeParse({ ...session, runtime: { conversationId: '1' } }).success, false);
  assert.equal(
    Session.safeParse({ ...session, workspace: { ...session.workspace, provider: 'docker' } }).success,
    false,
  );
  assert.equal(Session.safeParse({ ...session, capabilities: {} }).success, false);
});

test('a title is the first line of the first message, trimmed and capped, and updates are never empty', () => {
  assert.equal(sessionTitle('\n  Fix the login bug  \nIt fails on Safari'), 'Fix the login bug');
  assert.equal(sessionTitle('x'.repeat(SESSION_TITLE_LIMIT + 5)), 'x'.repeat(SESSION_TITLE_LIMIT));

  assert.deepEqual(UpdateSessionRequest.parse({ title: '  Login  ' }), { title: 'Login' });
  assert.equal(UpdateSessionRequest.safeParse({}).success, false);
  assert.deepEqual(UpdateSessionRequest.parse({ environment: null }), { environment: null });

  for (const title of ['   ', 'x'.repeat(SESSION_TITLE_LIMIT + 1), null]) {
    assert.equal(UpdateSessionRequest.safeParse({ title }).success, false);
  }
});

test('a title drops half of a surrogate pair, including one the cut makes, and a title holding one is refused', () => {
  const title = sessionTitle('a'.repeat(SESSION_TITLE_LIMIT - 1) + '😀 rest');

  assert.equal(title, 'a'.repeat(SESSION_TITLE_LIMIT - 1));
  // encodeURIComponent throws on a lone surrogate, as a client's JSON decoder refuses one.
  assert.doesNotThrow(() => encodeURIComponent(title));
  assert.ok(SessionTitle.safeParse(title).success);
  assert.equal(sessionTitle('Fix \uD83D login'), 'Fix  login');
  assert.ok(SessionTitle.safeParse('Fix 😀 login').success);
  assert.equal(SessionTitle.safeParse('Fix \uD83D').success, false);
  assert.equal(SessionTitle.safeParse('\uDE00 login').success, false);
});

test('message admission preserves text and rejects invalid or unbounded input', () => {
  assert.equal(SubmitMessageRequest.parse({ operationId: id, text: '  hello  ' }).text, '  hello  ');

  for (const text of ['', ' \n\t', 'x'.repeat(64_001)]) {
    assert.equal(SubmitMessageRequest.safeParse({ operationId: id, text }).success, false);
  }

  assert.equal(SubmitMessageRequest.safeParse({ operationId: 'invalid', text: 'hello' }).success, false);
});

test('cancellation targets a run, and a receipt means admission rather than completion', () => {
  assert.ok(CancelRunRequest.safeParse({ operationId: id, runId: id }).success);
  assert.equal(CancelRunRequest.safeParse({ operationId: id }).success, false);

  const receipt = {
    operationId: id,
    sessionId: id,
    conversationId: '1',
    runId: id,
    action: 'submit_message',
    status: 'accepted',
    acceptedAt: now,
  };

  const restored = [{ operationId: id, mode: 'followUp', text: 'keep this draft', attachments: [attachment] }];
  assert.deepEqual(
    CancelRunResponse.parse({ ...receipt, action: 'cancel_run', restoredMessages: restored }).restoredMessages,
    restored,
  );
  assert.equal(CancelRunResponse.safeParse({ ...receipt, restoredMessages: restored }).success, false);
  assert.ok(OperationReceipt.safeParse(receipt).success);
  assert.equal(OperationReceipt.safeParse({ ...receipt, status: 'completed' }).success, false);
});

test('unknown outcomes cannot masquerade as success', () => {
  assert.equal(ToolOutcome.safeParse({ kind: 'uncertain', reason: 'Lost connection' }).success, false);
  assert.equal(RunState.safeParse({ kind: 'idle', runId: id }).success, false);
  assert.equal(RunState.safeParse({ kind: 'running' }).success, false);
});

test('conversation IDs are path-safe, and a message names distinct uploads, with text or without', () => {
  for (const bad of ['', 'a/b', '..', 'x'.repeat(65)]) assert.equal(ConversationId.safeParse(bad).success, false);

  const message = { operationId: id, text: 'see this' };
  const ids = Array.from({ length: ATTACHMENT_LIMITS.perMessage + 1 }, () => crypto.randomUUID());
  assert.ok(SubmitMessageRequest.safeParse({ ...message, attachments: ids.slice(1) }).success);
  assert.ok(SubmitMessageRequest.safeParse({ ...message, text: '', attachments: [id] }).success);

  for (const refused of [{ attachments: ids }, { attachments: [id, id] }, { text: ' ' }, { text: '', attachments: [] }])
    assert.equal(SubmitMessageRequest.safeParse({ ...message, ...refused }).success, false, JSON.stringify(refused));
});

test('an attachment carries what a client shows of it, never its bytes, and its name is no path', () => {
  assert.ok(ContentBlock.safeParse({ kind: 'attachment', attachment }).success);
  assert.equal(Attachment.safeParse({ ...attachment, data: 'AAAA' }).success, false);

  for (const name of ['Bericht März.pdf', '.env', 'スクリーンショット.png'])
    assert.ok(UploadQuery.safeParse({ name }).success, name);

  for (const name of ['', '../a', 'a\\b', 'a\nb', 'x'.repeat(256)])
    assert.equal(UploadQuery.safeParse({ name }).success, false, name);
});

test('a user message says how it reached the agent, and one stored before that still reads', () => {
  const message = {
    id: '9',
    createdAt: now,
    kind: 'message',
    role: 'user',
    content: [{ kind: 'text', text: 'Use pnpm, not npm.' }],
    status: 'committed',
  };

  const sent = { operationId: crypto.randomUUID(), steered: true };

  assert.deepEqual(Entry.parse({ ...message, sent }), { ...message, sent });
  assert.ok(Entry.safeParse(message).success, 'no mark: how it was sent is not known');
  assert.equal(Entry.safeParse({ ...message, sent: { operationId: sent.operationId } }).success, false);
  assert.equal(Entry.safeParse({ ...message, sent: { ...sent, mode: 'steer' } }).success, false, 'strict');
  assert.equal(Entry.safeParse({ ...message, sent: { ...sent, operationId: '' } }).success, false);
});

test('pagination validates URL query strings and bounds', () => {
  assert.deepEqual(PageQuery.parse({}), { limit: 50 });
  assert.deepEqual(PageQuery.parse({ limit: '10', cursor: 'opaque' }), { limit: 10, cursor: 'opaque' });

  for (const limit of ['0', '101', '1.5', 'nope', '']) assert.equal(PageQuery.safeParse({ limit }).success, false);
});

test('an entry never carries an app run identity or a notice its text', () => {
  const entry = { id: '42', createdAt: new Date().toISOString() };

  assert.ok(EntryId.safeParse('42').success && EntryId.safeParse('live').success);
  assert.equal(EntryId.safeParse('').success, false);
  assert.ok(Entry.safeParse({ ...entry, kind: 'compaction' }).success);
  assert.equal(Entry.safeParse({ ...entry, kind: 'compaction', runId: id }).success, false);
  assert.ok(Entry.safeParse({ ...entry, kind: 'notice' }).success);
  assert.equal(Entry.safeParse({ ...entry, kind: 'notice', text: 'Only for the model.' }).success, false);
});

test('keys are write-only, bounded and separate from credential metadata', () => {
  assert.deepEqual(SetModelCredentialRequest.parse({ key: '  private  ' }), { key: 'private' });

  for (const key of ['', '  ', 'x'.repeat(8193)])
    assert.equal(SetModelCredentialRequest.safeParse({ key }).success, false);
  assert.equal(
    ModelCredentialStatus.safeParse({ provider: 'anthropic', configured: true, source: 'client', key: 'private' })
      .success,
    false,
  );
  assert.equal(
    ModelCredentialStatus.safeParse({ provider: 'anthropic', configured: true, source: 'disabled' }).success,
    false,
  );
});
