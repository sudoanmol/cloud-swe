import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';

import { z } from 'zod';

import { Account, ListRepositoriesResponse } from '../src/account.ts';
import { Attachment } from '../src/attachments.ts';
import { BackgroundCommand, BackgroundOutput } from '../src/background.ts';
import { Changes, GitRefs } from '../src/changes.ts';
import { AuthToken, ModelCredentialStatus } from '../src/credentials.ts';
import { EnvironmentView, ListEnvironmentsResponse, SecretRequest } from '../src/environments.ts';
import { DirectoryListing, FileContent, FileSearchResult } from '../src/files.ts';
import {
  ApiError,
  CancelRunResponse,
  ContentBlock,
  CreateSessionResponse,
  Entry,
  HistoryResponse,
  ListModelsResponse,
  ListSessionsResponse,
  MessageFrom,
  OperationReceipt,
  RewindReceipt,
  RunState,
  Session,
  SessionEvent,
  SessionSummary,
  Snapshot,
  ToolOutcome,
} from '../src/index.ts';
import { Question } from '../src/interaction.ts';
import { ListMcpServersResponse, McpServerView, McpTestResult } from '../src/mcp.ts';
import { SearchSessionsResponse, SessionMatch } from '../src/search.ts';

const DIR = new URL('../fixtures/', import.meta.url);

// Fixed values, so a run reproduces every file exactly.
const at = '2026-11-16T09:30:00.000Z';
const later = '2026-11-16T09:31:00.000Z';
const sessionId = '0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c';
const workspaceId = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const operationId = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';
const runId = '3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b';
const attachmentId = '4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f6a7b8c';
const queuedId = '5a6b7c8d-9e0f-4a1b-8c3d-4e5f6a7b8c9d';

const text = { kind: 'text', text: 'The test fails because the token expired.' };
const image = { kind: 'image', attachmentId, mediaType: 'image/png' };
const toolCall = { kind: 'tool_call', toolCallId: 'toolu_01', name: 'bash', arguments: { command: 'pnpm test' } };

const runStates = {
  idle: { kind: 'idle' },
  running: { kind: 'running', runId },
  cancelling: { kind: 'cancelling', runId },
  completed: { kind: 'completed', runId },
  cancelled: { kind: 'cancelled', runId },
  waiting: { kind: 'waiting', runId, for: 'subagents' },
  retrying: { kind: 'retrying', runId, code: 'overloaded', message: 'The model is overloaded.', nextAttemptAt: later },
  failed: { kind: 'failed', runId, code: 'rate_limited', message: 'The model is rate limited.', for: 'command' },
  uncertain: { kind: 'uncertain', runId, operationId, reason: 'The sandbox stopped answering.' },
};

const toolOutcomes = {
  unavailable: { kind: 'unavailable', reason: 'The call ended without a readable result' },
  pending: { kind: 'pending' },
  running: { kind: 'running', output: 'Running 12 tests' },
  succeeded: { kind: 'succeeded', output: '12 passed' },
  failed: { kind: 'failed', message: 'Command exited with code 1', output: '1 failed' },
  interrupted: { kind: 'interrupted', reason: 'The run was cancelled', output: '3 passed' },
  uncertain: { kind: 'uncertain', operationId, reason: 'Remote command interruption is not confirmed', output: '' },
};

const tool = {
  toolCallId: 'toolu_01',
  parentToolCallId: null,
  name: 'bash',
  arguments: { command: 'pnpm test' },
  outcome: toolOutcomes.succeeded,
  nestedCalls: [{ localId: 1, name: 'read', argumentsPreview: 'src/auth.ts', status: 'succeeded', durationMs: 12 }],
  images: [{ attachmentId, mediaType: 'image/png' }],
};

const entries = {
  notice: { id: '2', createdAt: at, kind: 'notice' },
  compaction: { id: '3', createdAt: at, kind: 'compaction' },
  message: {
    id: '4',
    createdAt: at,
    kind: 'message',
    role: 'user',
    content: [text, image],
    status: 'committed',
    from: { kind: 'person' },
    sent: { operationId: '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d', steered: true },
  },
  tool: { id: '5', createdAt: later, kind: 'tool', ...tool },
};

const question = {
  id: '7c8d9e0f-1a2b-4c3d-8e5f-6a7b8c9d0e1f',
  questions: [
    {
      question: 'Which cache should the service use?',
      header: 'Cache',
      options: [
        { label: 'Redis', description: 'Shared between instances' },
        { label: 'LRU', description: 'In process' },
      ],
      multiSelect: false,
    },
  ],
  createdAt: at,
};

const questions = {
  pending: { ...question, state: 'pending' },
  answered: {
    ...question,
    state: 'answered',
    answers: [{ questionIndex: 0, selected: ['LRU'] }],
    decidedAt: later,
  },
  declined: { ...question, state: 'declined', decidedAt: later },
};

const secretRequest = {
  id: '8d9e0f1a-2b3c-4d4e-9f6a-7b8c9d0e1f2a',
  environment: 'dev',
  name: 'OPENAI_API_KEY',
  hosts: ['api.openai.com'],
  header: 'Authorization',
  format: 'Bearer {key}',
  reason: 'To call the model in the integration tests',
  state: 'pending',
  createdAt: at,
};

const credentialStatuses = {
  client: { provider: 'anthropic', source: 'client', configured: true },
  server: { provider: 'anthropic', source: 'server', configured: true },
  disabled: { provider: 'anthropic', source: 'disabled', configured: false },
  none: { provider: 'anthropic', source: 'none', configured: false },
};

const background = {
  id: '9e0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3b',
  command: 'pnpm dev',
  cwd: '/home/user/hello',
  conversationId: '1',
  startedAt: at,
  checkedAt: later,
};

const backgroundCommands = {
  starting: { ...background, checkedAt: null, state: 'starting' },
  running: { ...background, state: 'running', stopping: false },
  exited: {
    ...background,
    state: 'exited',
    exitCode: 143,
    termination: 'stopped',
    stoppedBy: 'user',
    endedAt: later,
  },
  lost: {
    ...background,
    state: 'lost',
    reason: 'The sandbox was deleted, which ended this command; it may have partially run and was not retried',
    endedAt: later,
  },
};

const other = { sessionId: '3b4c5d6e-7f8a-4b9c-8d1e-2f3a4b5c6d7e', title: 'Find the slow query' };

const senders = {
  person: { kind: 'person' },
  question: { kind: 'question', question: questions.answered },
  secret_request: { kind: 'secret_request', request: { ...secretRequest, state: 'provided', decidedAt: later } },
  task: { kind: 'task', ...other },
  message: { kind: 'message', ...other },
  report: { kind: 'report', ...other, state: 'failed', reason: 'The model is rate limited.' },
  command: { kind: 'command', command: backgroundCommands.exited },
};

const session = Session.parse({
  id: sessionId,
  title: 'Fix the login bug',
  activeConversationId: '1',
  model: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
  workspace: { id: workspaceId, state: 'running' },
  environment: 'dev',
  run: runStates.running,
  compaction: null,
  compactionFailure: null,
  pending: [
    {
      operationId,
      runId,
      mode: 'followUp',
      status: 'queued',
      from: { kind: 'person' },
      text: 'Then run lint',
      attachments: [attachmentId],
    },
  ],
  repos: [{ url: 'https://github.com/octo/hello', path: 'hello', base: true }],
  questions: [questions.pending],
  secretRequests: [secretRequest],
  todos: [
    {
      id: 1,
      subject: 'Fix the token check',
      activeForm: 'Fixing the token check',
      status: 'in_progress',
      blockedBy: [],
    },
  ],
  backgroundCommands: [backgroundCommands.running],
  usage: {
    input: 1200,
    output: 3400,
    cacheRead: 52_000,
    cacheWrite: 8000,
    totalTokens: 64_600,
    cost: { input: 0.0036, output: 0.051, cacheRead: 0.0156, cacheWrite: 0.03, total: 0.1002 },
  },
  archivedAt: null,
  createdAt: at,
  updatedAt: later,
});

const summary = SessionSummary.parse({
  id: sessionId,
  title: session.title,
  preview: 'Fixed the token check.',
  run: session.run,
  openRequests: 2,
  activeConversationId: session.activeConversationId,
  baseRepo: { url: 'https://github.com/octo/hello', name: 'octo/hello' },
  archivedAt: null,
  createdAt: at,
  updatedAt: later,
});

const live = {
  message: { createdAt: later, content: [text] },
  tools: [{ ...tool, outcome: toolOutcomes.running }],
  toolsTruncated: false,
};

const fileContents = {
  text: {
    kind: 'text',
    path: 'hello/src/login.ts',
    size: 61,
    text: 'export const expired = (at: number) => at < Date.now();\n',
  },
  binary: { kind: 'binary', path: 'hello/assets/logo.png', size: 18_244 },
  too_large: { kind: 'too_large', path: 'hello/data/fixtures.json', size: 4_812_330, limit: 1_048_576 },
};

const head = 'c0ffee5e1f0b4a2d9e8c7b6a5f4e3d2c1b0a9f8e';
const mergeBase = '5eedfa11b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7';

const changes = {
  repo: 'hello',
  scope: 'branch',
  base: { ref: 'origin/main', sha: mergeBase },
  head,
  files: [
    {
      path: 'src/login.ts',
      oldPath: null,
      status: 'modified',
      added: 2,
      removed: 1,
      binary: false,
      patch: [
        'diff --git a/src/login.ts b/src/login.ts',
        'index 3b18e51..a1c2d3e 100644',
        '--- a/src/login.ts',
        '+++ b/src/login.ts',
        '@@ -1 +1,2 @@',
        '-export const expired = (at: number) => at <= Date.now();',
        '+// A token is still valid in the millisecond it expires.',
        '+export const expired = (at: number) => at < Date.now();',
        '',
      ].join('\n'),
      patchTruncated: false,
    },
    {
      path: 'src/session.ts',
      oldPath: 'src/auth.ts',
      status: 'renamed',
      added: 0,
      removed: 0,
      binary: false,
      patch:
        'diff --git a/src/auth.ts b/src/session.ts\nsimilarity index 100%\nrename from src/auth.ts\nrename to src/session.ts\n',
      patchTruncated: false,
    },
    {
      path: 'assets/logo.png',
      oldPath: null,
      status: 'added',
      added: null,
      removed: null,
      binary: true,
      patch:
        'diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\nBinary files /dev/null and b/assets/logo.png differ\n',
      patchTruncated: false,
    },
  ],
  totals: { files: 3, added: 2, removed: 1 },
  truncated: false,
};

const history = {
  entries: [entries.compaction, entries.message, entries.tool],
  nextCursor: 'eyJzZXNzaW9uSWQiOiIuLi4ifQ',
};
const snapshot = { conversationId: '1', session, history, live };
const receipt = { operationId, sessionId, conversationId: '1', runId, status: 'accepted', acceptedAt: at };

const mcpServer = { name: 'linear', origin: 'https://mcp.linear.app', updatedAt: at };

const mcpTests = {
  connected: { status: 'connected', tools: 23 },
  sign_in: { status: 'sign_in', url: 'https://mcp.linear.app/authorize?response_type=code' },
  failed: { status: 'failed', message: "The server can't be reached." },
};

type Sample = readonly [z.ZodType, unknown];

const variants = <V>(name: string, schema: z.ZodType, values: Readonly<Record<string, V>>) =>
  Object.entries(values).map(([variant, value]): [string, Sample] => [`${name}.${variant}`, [schema, value]]);

const FIXTURES = new Map<string, Sample>([
  ['ApiError', [ApiError, { error: { code: 'session_not_found', message: "That session doesn't exist." } }]],
  [
    'ApiError.no_memory',
    [
      ApiError,
      {
        error: {
          code: 'sandbox_no_memory',
          message: 'The sandbox server has no memory left. Wait for other chats to finish, then try again.',
        },
      },
    ],
  ],
  ['Session', [Session, session]],
  [
    'Session.waiting',
    [
      Session,
      {
        ...session,
        workspace: {
          id: workspaceId,
          state: 'waiting',
          wait: { for: 'starts', since: '2026-07-14T12:00:00.000Z', nextTryAt: '2026-07-14T12:20:00.000Z' },
        },
      },
    ],
  ],
  ['CreateSessionResponse', [CreateSessionResponse, { operationId, session }]],
  ['ListSessionsResponse', [ListSessionsResponse, { sessions: [summary], nextCursor: null }]],
  [
    'SearchSessionsResponse',
    [
      SearchSessionsResponse,
      {
        results: [
          { session: summary, match: { field: 'title' } },
          {
            session: summary,
            match: { field: 'preview', snippet: 'Fixed the token check.' },
          },
          { session: summary, match: { field: 'repo' } },
        ],
        nextCursor: 'YWN0aXZpdHk6MjAyNi0xMi0wM1QxMDowMDowMC4wMDBaOi4uLg',
      },
    ],
  ],
  ['OperationReceipt', [OperationReceipt, { ...receipt, action: 'submit_message' }]],
  [
    'CancelRunResponse',
    [
      CancelRunResponse,
      {
        ...receipt,
        operationId: queuedId,
        action: 'cancel_run',
        restoredMessages: [{ operationId, mode: 'followUp', text: 'Then run lint', attachments: [attachmentId] }],
      },
    ],
  ],
  [
    'RewindReceipt',
    [
      RewindReceipt,
      {
        operationId,
        sessionId,
        conversationId: '231',
        action: 'rewind_conversation',
        status: 'accepted',
        acceptedAt: at,
      },
    ],
  ],
  ['HistoryResponse', [HistoryResponse, history]],
  ['Snapshot', [Snapshot, snapshot]],
  ['Attachment', [Attachment, { id: attachmentId, mediaType: 'image/png', bytes: 482_113 }]],
  ['AuthToken', [AuthToken, { token: 'bearer-token-from-sign-in' }]],
  [
    'Account',
    [
      Account,
      {
        github: {
          id: '583231',
          login: 'octocat',
          name: 'The Octocat',
          avatarUrl: 'https://avatars.githubusercontent.com/u/583231?v=4',
        },
      },
    ],
  ],
  [
    'ListRepositoriesResponse',
    [
      ListRepositoriesResponse,
      {
        repositories: [
          {
            url: 'https://github.com/octocat/hello-world',
            name: 'octocat/hello-world',
            private: false,
            defaultBranch: 'main',
            pushedAt: at,
          },
          {
            url: 'https://github.com/octocat/notes',
            name: 'octocat/notes',
            private: true,
            defaultBranch: 'trunk',
            pushedAt: null,
          },
        ],
      },
    ],
  ],
  ['SecretRequest', [SecretRequest, secretRequest]],
  ['SecretRequest.saved', [SecretRequest, { ...secretRequest, saved: true }]],
  [
    'EnvironmentView',
    [
      EnvironmentView,
      {
        name: 'dev',
        variables: {
          DATABASE_URL: { value: 'postgres://localhost/dev', updatedAt: at, updatedBy: { kind: 'client' } },
          API_HOST: { value: 'localhost:8787', updatedAt: later, updatedBy: { kind: 'session', sessionId } },
        },
        networkSecrets: {
          OPENAI_API_KEY: { hosts: ['api.openai.com'], header: 'Authorization', format: 'Bearer {key}', updatedAt: at },
        },
        createdAt: at,
        updatedAt: at,
      },
    ],
  ],
  ['ListEnvironmentsResponse', [ListEnvironmentsResponse, { environments: [] }]],
  [
    'BackgroundOutput',
    [
      BackgroundOutput,
      {
        command: backgroundCommands.running,
        live: true,
        offset: 4096,
        outputBytes: 4135,
        skippedBytes: 0,
        text: '  VITE ready\n  Local: http://localhost:5173/\n',
      },
    ],
  ],
  [
    'DirectoryListing',
    [
      DirectoryListing,
      {
        path: 'hello',
        entries: [
          { name: 'src', path: 'hello/src', kind: 'directory', size: 4096 },
          { name: 'README.md', path: 'hello/README.md', kind: 'file', size: 1290 },
          { name: 'current', path: 'hello/current', kind: 'symlink', size: 7 },
        ],
        truncated: false,
      },
    ],
  ],
  [
    'FileSearchResult',
    [
      FileSearchResult,
      {
        query: 'login',
        matches: [{ name: 'login.ts', path: 'hello/src/login.ts', kind: 'file', size: 61 }],
        truncated: false,
      },
    ],
  ],
  [
    'ListModelsResponse',
    [
      ListModelsResponse,
      {
        providers: [
          {
            provider: 'anthropic',
            configured: true,
            models: [
              {
                id: 'claude-sonnet-5-6',
                name: 'Claude Sonnet 5.6',
                contextWindow: 400_000,
                efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              },
            ],
          },
          {
            provider: 'google',
            configured: false,
            models: [
              {
                id: 'gemini-4-carbon',
                name: 'Gemini 4 Carbon',
                contextWindow: 400_000,
                efforts: ['low', 'medium', 'high'],
              },
            ],
          },
        ],
      },
    ],
  ],
  ['Changes', [Changes, changes]],
  [
    'GitRefs',
    [
      GitRefs,
      {
        repo: 'hello',
        head: { branch: 'cloud-swe/fix-login-0b9a5c1e', sha: head },
        defaultBase: 'origin/main',
        refs: [
          { name: 'cloud-swe/fix-login-0b9a5c1e', remote: false, sha: head },
          { name: 'main', remote: false, sha: mergeBase },
          { name: 'origin/main', remote: true, sha: mergeBase },
        ],
        commits: [{ sha: head, subject: 'Fix the token expiry check', author: 'cloud-swe[bot]', committedAt: later }],
      },
    ],
  ],
  ...variants('FileContent', FileContent, fileContents),
  ...variants('RunState', RunState, runStates),
  ...variants('MessageFrom', MessageFrom, senders),
  ...variants('ContentBlock', ContentBlock, {
    text,
    reasoning: { kind: 'reasoning', text: 'Check the expiry.' },
    tool_call: toolCall,
    image,
  }),
  ...variants('ToolOutcome', ToolOutcome, toolOutcomes),
  ...variants('Entry', Entry, entries),
  ...variants('SessionEvent', SessionEvent, {
    snapshot: { kind: 'snapshot', snapshot },
    session: { kind: 'session', session },
    entries: { kind: 'entries', after: '4', entries: [entries.tool] },
    live: { kind: 'live', live },
  }),
  ...variants('Question', Question, questions),
  ...variants('ModelCredentialStatus', ModelCredentialStatus, credentialStatuses),
  ...variants('BackgroundCommand', BackgroundCommand, backgroundCommands),
  // The app has no screen for these, and its tests decode every sample outside this folder.
  ['without-app/McpServerView', [McpServerView, { ...mcpServer, auth: 'oauth', tools: 23 }]],
  [
    'without-app/ListMcpServersResponse',
    [
      ListMcpServersResponse,
      {
        servers: [
          { ...mcpServer, auth: 'none', tools: null },
          { ...mcpServer, name: 'notes', origin: 'http://localhost:3000', auth: 'key', tools: 4 },
        ],
      },
    ],
  ],
  ...variants('without-app/McpTestResult', McpTestResult, mcpTests),
]);

// Key order is the schema's and every value is fixed, so the text is the same on every run.
const rendered = new Map(
  [...FIXTURES].map(([name, [schema, value]]) => [`${name}.json`, `${JSON.stringify(schema.parse(value), null, 2)}\n`]),
);

test('every variant of every client-facing union has a fixture', () => {
  const unions = {
    RunState,
    ContentBlock,
    ToolOutcome,
    Entry,
    SessionEvent,
    Question,
    ModelCredentialStatus,
    BackgroundCommand,
    FileContent,
    'without-app/McpTestResult': McpTestResult,
  };

  for (const [name, union] of Object.entries(unions)) {
    const { discriminator } = union.def;

    const covered = [...FIXTURES].flatMap(([key, [, value]]) =>
      key.startsWith(`${name}.`) ? [[key, z.looseObject({}).parse(value)[discriminator]]] : [],
    );

    for (const [key, tag] of covered)
      assert.equal(key, `${name}.${String(tag)}`, 'a variant fixture is named by its tag');
    assert.equal(covered.length, union.options.length, `${name} has a variant without a fixture`);
  }
});

// Unions inside a response, which have no fixture of their own: every variant shows in the response that carries it.
test('every variant of a union nested in a response appears in its fixture', () => {
  const sample = (name: string) => FIXTURES.get(name)?.[1];

  const search = SearchSessionsResponse.parse(sample('SearchSessionsResponse'));
  assert.deepEqual(
    new Set(search.results.map((result) => result.match.field)),
    new Set(SessionMatch.options.map((option) => option.shape.field.value)),
  );

  const view = EnvironmentView.parse(sample('EnvironmentView'));
  const updatedBy = EnvironmentView.shape.variables.valueType.shape.updatedBy;
  assert.deepEqual(
    new Set(Object.values(view.variables).map((variable) => variable.updatedBy.kind)),
    new Set(updatedBy.options.map((option) => option.shape.kind.value)),
  );

  const tool = Entry.parse(sample('Entry.tool'));
  assert.ok(tool.kind === 'tool');
  assert.ok(tool.nestedCalls.length > 0, 'Entry.tool has no nested call');
});

test('the committed fixtures are what the schemas produce', async () => {
  if (process.env.UPDATE_FIXTURES === '1') {
    await rm(DIR, { recursive: true, force: true });
    await mkdir(new URL('without-app/', DIR), { recursive: true });

    for (const [file, json] of rendered) await writeFile(new URL(file, DIR), json);
  }

  const hint = 'run `bun run --cwd protocol fixtures` and commit protocol/fixtures/';
  const files = (await readdir(DIR, { recursive: true })).filter((file) => file.endsWith('.json'));
  assert.deepEqual(files.sort(), [...rendered.keys()].sort(), hint);

  for (const [file, json] of rendered)
    assert.equal(await readFile(new URL(file, DIR), 'utf8'), json, `${file}: ${hint}`);
});
