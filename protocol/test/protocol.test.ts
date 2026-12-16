/**
 * Path: protocol/test/protocol.test.ts
 * Used by: pnpm test.
 * Purpose: Custom protocol transforms, refinements and security validations (template/conversation/attachment IDs, title/summary projection, update non-empty refine, PKCE sign-in, write-only model keys).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ATTACHMENT_LIMITS } from '../src/attachments.ts';
import {
  APP_REDIRECT_URI,
  ExchangeSignInCodeRequest,
  LoginQuery,
  ModelCredentialStatus,
  SetModelCredentialRequest,
} from '../src/credentials.ts';
import { Repo } from '../src/git.ts';
import {
  ContentBlock,
  ConversationId,
  Session,
  SESSION_TITLE_LIMIT,
  sessionSummary,
  sessionTitle,
  SessionTitle,
  SubmitMessageRequest,
  TemplateName,
  UpdateSessionRequest,
} from '../src/index.ts';

const id = 'fa879d6e-bd71-48df-a621-f070c8df45da';
const now = '2026-10-29T12:00:00Z';

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const session = {
  id,
  title: null,
  activeConversationId: '1',
  model: { provider: 'anthropic', id: 'claude-sonnet-5-5', effort: 'high' },
  workspace: { id, state: 'running' },
  environment: null,
  run: { kind: 'idle' },
  compaction: null,
  compactionFailure: null,
  pending: [],
  repos: [],
  questions: [],
  secretRequests: [],
  todos: [],
  usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } },
  createdAt: now,
  updatedAt: now,
};

test('clients name a template, never a sandbox or path', () => {
  for (const template of ['', 'bx_23456789/', '../base', 'a'.repeat(65), 'has space']) {
    assert.equal(TemplateName.safeParse(template).success, false);
  }

  assert.ok(TemplateName.safeParse('cloud-swe.v2').success);
});

test('a title is the first line of the first message, trimmed and capped, and updates are never empty', () => {
  assert.equal(sessionTitle('\n  Fix the login bug  \nIt fails on Safari'), 'Fix the login bug');
  assert.equal(sessionTitle('x'.repeat(SESSION_TITLE_LIMIT + 5)), 'x'.repeat(SESSION_TITLE_LIMIT));

  assert.deepEqual(UpdateSessionRequest.parse({ title: '  Login  ' }), { title: 'Login' });
  assert.equal(UpdateSessionRequest.safeParse({}).success, false);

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

test('a session summary counts open requests and derives the base repository name', () => {
  const question = {
    id,
    questions: [
      {
        question: 'Which cache?',
        header: 'Cache',
        options: [
          { label: 'LRU', description: 'In process' },
          { label: 'Redis', description: 'Shared' },
        ],
        multiSelect: false,
      },
    ],
    createdAt: now,
  };

  const parsed = Session.parse({
    ...session,
    repos: Repo.array().parse([
      { url: 'https://github.com/octo/tools', path: 'tools', base: false },
      { url: 'https://github.com/octo/hello', path: 'hello', base: true },
    ]),
    questions: [
      { ...question, state: 'pending' },
      { ...question, state: 'declined', decidedAt: now },
    ],
  });

  const summary = sessionSummary(parsed, 'Fixed it');

  assert.equal(summary.openRequests, 1);
  assert.equal(summary.activeConversationId, '1');
  assert.deepEqual(summary.baseRepo, { url: 'https://github.com/octo/hello', name: 'octo/hello' });

  const nonGitHub = Session.parse({
    ...session,
    repos: Repo.array().parse([{ url: 'https://gitlab.com/group/repo', path: 'repo', base: true }]),
  });

  assert.equal(sessionSummary(nonGitHub, null).baseRepo?.name, 'gitlab.com/group/repo');
  assert.equal(sessionSummary(Session.parse(session), null).baseRepo, null);
});

test('conversation IDs are path-safe, and messages allow at most five distinct uploads with no inline image bytes', () => {
  for (const bad of ['', 'a/b', '..', 'x'.repeat(65)]) assert.equal(ConversationId.safeParse(bad).success, false);

  const message = { operationId: id, text: 'see this' };
  const ids = Array.from({ length: ATTACHMENT_LIMITS.perMessage + 1 }, () => crypto.randomUUID());
  assert.ok(SubmitMessageRequest.safeParse({ ...message, attachments: ids.slice(1) }).success);
  assert.equal(SubmitMessageRequest.safeParse({ ...message, attachments: ids }).success, false);
  assert.equal(SubmitMessageRequest.safeParse({ ...message, attachments: [id, id] }).success, false);
  assert.equal(SubmitMessageRequest.safeParse({ ...message, text: ' ', attachments: [id] }).success, false);

  assert.equal(ContentBlock.safeParse({ kind: 'image', data: 'AAAA', mediaType: 'image/png' }).success, false);
});

test('app sign-in takes an S256 challenge, and the exchange takes a one-time code with its verifier', () => {
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  const query = { redirect_uri: APP_REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256' };
  assert.ok(LoginQuery.safeParse(query).success);
  assert.ok(LoginQuery.safeParse({}).success, 'the browser flow for command-line use stays');
  assert.equal(LoginQuery.safeParse({ ...query, code_challenge_method: 'plain' }).success, false);
  assert.equal(LoginQuery.safeParse({ ...query, code_challenge: `${challenge}=` }).success, false);
  assert.equal(LoginQuery.safeParse({ redirect_uri: APP_REDIRECT_URI }).success, false);

  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.ok(ExchangeSignInCodeRequest.safeParse({ code: challenge, codeVerifier: verifier }).success);

  for (const codeVerifier of [verifier.slice(1), 'x'.repeat(129), `${verifier}/`]) {
    assert.equal(ExchangeSignInCodeRequest.safeParse({ code: challenge, codeVerifier }).success, false);
  }
});

test('model keys are trimmed and write-only in credential status', () => {
  assert.deepEqual(SetModelCredentialRequest.parse({ key: '  private  ' }), { key: 'private' });
  assert.equal(
    ModelCredentialStatus.safeParse({ provider: 'anthropic', configured: true, source: 'client', key: 'private' })
      .success,
    false,
  );
});
