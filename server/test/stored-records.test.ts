/**
 * Path: server/test/stored-records.test.ts
 * Used by: pnpm test.
 * Purpose: Rows exactly as production stored them, from before records were versioned on, read through the current code, upgrade on read, and project to the public shapes clients get.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse, CreateSessionRequest, OperationReceipt } from '@cloud-swe/protocol';
import {
  ConversationPointers,
  repoView,
  SessionCreation,
  sessionView,
  StoredQuestion,
  StoredSecretRequest,
  StoredSessionSummary,
  threadSummaryView,
} from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { readAccess } from '../src/git/access.ts';
import { readRepos } from '../src/git/repos.ts';
import { backgroundProjection, readBackground } from '../src/sandbox/background.ts';
import {
  fillSummaries,
  listSummaries,
  readCreation,
  readSessionCreation,
  readWorkspace,
  writeSummary,
} from '../src/sessions/catalog-store.ts';
import { sameRequest } from '../src/sessions/idempotency.ts';
import { readParsed } from '../src/storage.ts';
import {
  currentCancellation,
  currentMessageId,
  readCancellation,
  readMessage,
  readSession,
  writeSession,
} from '../src/thread-store.ts';
import { questionProjection } from '../src/tools/questions.ts';
import { secretRequestProjection } from '../src/tools/secret-requests.ts';
import { fakeSession, memoryStorage } from './fakes.ts';

// Captured 2026-11-16 by parsing realistic inputs with the schemas the deployed code stores with. Do not edit: these
// are what production holds.
const V0 = {
  session: {
    id: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    runtime: {
      conversationId: '1',
    },
    model: {
      provider: 'anthropic',
      id: 'claude-sonnet-5-5',
    },
    workspace: {
      id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
      provider: 'e2b',
      state: 'running',
    },
    environment: 'dev',
    capabilities: {
      submitMessage: false,
      steerMessage: false,
      queueMessage: false,
      cancelRun: false,
      tools: [],
      approvals: false,
      delegation: false,
    },
    run: {
      kind: 'idle',
    },
    compaction: null,
    compactionFailure: null,
    pending: [],
    repos: [],
    approvals: [],
    pullRequests: [],
    questions: [],
    secretRequests: [],
    todos: [],
    createdAt: '2026-11-10T09:30:00.000Z',
    updatedAt: '2026-11-10T09:30:00.000Z',
  },
  creation: {
    request: {
      operationId: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
      template: 'cloud-swe',
      environment: 'dev',
      repo: {
        url: 'https://github.com/octo/hello',
        branch: 'main',
      },
      model: {
        provider: 'anthropic',
        id: 'claude-sonnet-5-5',
      },
    },
    sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    workspaceId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    createdAt: '2026-11-10T09:30:00.000Z',
  },
  plainCreation: {
    request: {
      operationId: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
      template: 'cloud-swe',
      model: {
        provider: 'anthropic',
        id: 'claude-sonnet-5-5',
      },
    },
    sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    workspaceId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    createdAt: '2026-11-10T09:30:00.000Z',
  },
  workspace: {
    id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    provider: 'e2b',
    sandboxId: 'i8x2k4m6',
    state: 'running',
    lastActiveAt: '2026-11-10T09:30:00.000Z',
  },
  deleting: {
    id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    provider: 'e2b',
    sandboxId: 'i8x2k4m6',
    state: 'deleted',
    deletePending: true,
    lastActiveAt: '2026-11-10T09:30:00.000Z',
  },
  message: {
    request: {
      operationId: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
      mode: 'reject',
      text: 'Fix the failing test',
    },
    model: {
      provider: 'anthropic',
      id: 'claude-sonnet-5-5',
    },
    receipt: {
      operationId: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
      sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
      runId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: '2026-11-10T09:30:00.000Z',
    },
    state: 'accepted',
  },
  followUp: {
    request: {
      operationId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
      mode: 'followUp',
      text: 'Approval x is succeeded.',
    },
    model: {
      provider: 'anthropic',
      id: 'claude-sonnet-5-5',
    },
    receipt: {
      operationId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
      sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
      runId: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: '2026-11-10T09:30:00.000Z',
    },
    state: 'prepared',
    notice: 'The sandbox was replaced.',
    system: true,
  },
  cancel: {
    request: {
      operationId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
      runId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
    },
    messageOperationIds: ['e82d700b-576c-4d17-b2f5-ef33ca24c5e3', '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e'],
    withdrawnSystemIds: [],
    receipt: {
      operationId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
      sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
      runId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
      action: 'cancel_run',
      status: 'accepted',
      acceptedAt: '2026-11-10T09:30:00.000Z',
      restoredMessages: [
        {
          operationId: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
          mode: 'followUp',
          text: 'Then run lint',
        },
      ],
    },
    state: 'accepted',
  },
  questions: [
    {
      question: {
        id: '44444444-4444-4444-8444-444444444444',
        questions: [
          {
            question: 'Which cache?',
            header: 'Cache',
            options: [
              {
                label: 'Redis',
                description: 'Shared',
                preview: 'redis()',
              },
              {
                label: 'LRU',
                description: 'In process',
              },
            ],
            multiSelect: false,
          },
        ],
        createdAt: '2026-11-10T09:30:00.000Z',
        state: 'pending',
      },
      delivered: false,
    },
    {
      question: {
        id: '55555555-5555-4555-8555-555555555555',
        questions: [
          {
            question: 'Which cache?',
            header: 'Cache',
            options: [
              {
                label: 'Redis',
                description: 'Shared',
                preview: 'redis()',
              },
              {
                label: 'LRU',
                description: 'In process',
              },
            ],
            multiSelect: false,
          },
        ],
        createdAt: '2026-11-10T09:30:00.000Z',
        state: 'answered',
        answers: [
          {
            questionIndex: 0,
            selected: ['LRU'],
            notes: 'keep it small',
          },
        ],
        globalNote: 'thanks',
        decidedAt: '2026-11-10T09:30:00.000Z',
      },
      delivered: true,
    },
  ],
  secretRequests: [
    {
      request: {
        id: '66666666-6666-4666-8666-666666666666',
        environment: 'dev',
        name: 'OPENAI_API_KEY',
        hosts: ['api.openai.com'],
        header: 'Authorization',
        reason: 'To call the model in tests',
        state: 'pending',
        createdAt: '2026-11-10T09:30:00.000Z',
      },
      delivered: false,
    },
    {
      request: {
        id: '77777777-7777-4777-8777-777777777777',
        environment: 'dev',
        name: 'STRIPE_KEY',
        hosts: ['api.stripe.com'],
        header: 'Authorization',
        reason: 'Payments',
        state: 'provided',
        confirmedHosts: ['api.stripe.com'],
        createdAt: '2026-11-10T09:30:00.000Z',
        decidedAt: '2026-11-10T09:30:00.000Z',
      },
      delivered: true,
    },
  ],
  repos: [
    {
      url: 'https://github.com/octo/hello',
      path: 'hello',
      base: true,
    },
    {
      url: 'https://gitlab.com/group/tool',
      path: 'tool',
      base: false,
    },
  ],
  gitAccess: {
    tokens: [
      {
        hash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        expiresAt: 1793000000000,
      },
    ],
  },
};

const sessionId = V0.session.id;
const op = V0.creation.request.operationId;
const run = V0.message.receipt.runId;

function storage() {
  return memoryStorage(
    new Map<string, unknown>([
      ['session', V0.session],
      [`operation:${op}`, V0.creation],
      [`id:${sessionId}`, V0.plainCreation],
      [`workspace:${V0.workspace.id}`, V0.workspace],
      [`message:${op}`, V0.message],
      [`message:${run}`, V0.followUp],
      [`cancel:${run}`, V0.cancel],
      ...V0.questions.map((row): [string, unknown] => [`question:${row.question.id}`, row]),
      ...V0.secretRequests.map((row): [string, unknown] => [`secretRequest:${row.request.id}`, row]),
      ['repos', V0.repos],
      ['gitAccess', V0.gitAccess],
    ]),
  );
}

test('version-0 Thread and Catalog rows read through the current code', async () => {
  const rows = storage();

  // Version 1 added the title and version 2 moved the conversation line into the primary thread; the public-only
  // fields drop out.
  assert.deepEqual(await readSession(rows), {
    id: sessionId,
    model: V0.session.model,
    workspace: { id: V0.session.workspace.id },
    environment: 'dev',
    threads: [
      {
        id: sessionId,
        kind: 'primary',
        name: null,
        parentThreadId: null,
        conversationId: V0.session.runtime.conversationId,
        title: null,
        cwd: null,
        worktree: null,
        createdAt: V0.session.createdAt,
      },
    ],
    createdAt: V0.session.createdAt,
    version: 2,
  });

  // Version 1 lifted the template and model out of the request, which keeps what the client sent.
  const lifted = { template: 'cloud-swe', model: V0.creation.request.model, version: 1 };
  const creation = await readCreation(rows, op);
  assert.deepEqual(creation, { ...V0.creation, ...lifted });
  assert.deepEqual(await readSessionCreation(rows, sessionId), { ...V0.plainCreation, ...lifted });
  assert.deepEqual(await readWorkspace(rows, V0.workspace.id), { ...V0.workspace, version: 0 });
  assert.deepEqual(await readAccess(rows), { ...V0.gitAccess, version: 0 });

  // A retry of a creation made before versions, with the same body, is the same request.
  const resent = CreateSessionRequest.parse({
    ...V0.creation.request,
    repo: { url: 'https://github.com/Octo/Hello.git', branch: 'main' },
  });

  assert.ok(creation && sameRequest(creation.request, SessionCreation.shape.request.parse(resent)));

  // Version 1 put the conversation on receipts: before then every session had only Pi's root conversation. Version 2
  // named who wrote each message.
  const root = { conversationId: '1' };
  const message = await readMessage(rows, op);

  assert.deepEqual(message, {
    ...V0.message,
    receipt: { ...V0.message.receipt, ...root },
    source: 'user',
    version: 2,
  });
  assert.deepEqual(OperationReceipt.parse(message?.receipt), { ...V0.message.receipt, ...root });

  const { system: _system, ...followUp } = V0.followUp;

  assert.deepEqual(await readMessage(rows, run), {
    ...followUp,
    receipt: { ...V0.followUp.receipt, ...root },
    source: 'system',
    version: 2,
  });

  const cancel = await readCancellation(rows, run);

  assert.deepEqual(cancel, {
    ...V0.cancel,
    request: { ...V0.cancel.request, includeSubagents: false },
    receipt: { ...V0.cancel.receipt, ...root },
    version: 2,
  });

  assert.deepEqual(CancelRunResponse.parse(cancel?.receipt), {
    ...V0.cancel.receipt,
    ...root,
    restoredMessages: V0.cancel.receipt.restoredMessages.map((restored) => ({ ...restored, attachments: [] })),
  });
});

test('an upgraded row is what the next write stores; a current row is not upgraded again; a newer one fails', async () => {
  const rows = storage();
  const upgraded = await readSession(rows);
  assert.ok(upgraded);
  const named = { ...upgraded, threads: upgraded.threads.map((thread) => ({ ...thread, title: 'Named' })) };
  await writeSession(rows, named);

  assert.deepEqual(rows.rows.get('session'), named);
  assert.equal((await readSession(rows))?.threads[0]?.title, 'Named');

  rows.rows.set('session', { ...upgraded, version: 3 });
  await assert.rejects(readSession(rows));
});

test('version-0 rows project to the public shapes clients get', async () => {
  const rows = storage();

  const [pending, answered] = V0.questions.map((row) => row.question);
  assert.ok(pending && answered);

  assert.deepEqual(await questionProjection(rows), [
    pending,
    {
      ...answered,
      questions: answered.questions.map((item) => ({
        ...item,
        options: item.options.map(({ label, description }) => ({ label, description })),
      })),
    },
  ]);

  assert.deepEqual(
    await secretRequestProjection(rows),
    V0.secretRequests.map((row) => row.request),
  );

  assert.deepEqual((await readRepos(rows)).map(repoView), V0.repos);

  const stored = await readSession(rows);
  assert.ok(stored);

  const workspaceState = 'stopped';

  // The session as a client sees it: its primary thread on its active conversation with no title yet, and no
  // provider, capabilities, approvals or pull requests.
  const { id, runtime, workspace, environment, model, run, repos, createdAt, updatedAt } = V0.session;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const usage = { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } };
  const [primary] = stored.threads;
  assert.ok(primary);
  const summary = threadSummaryView(primary, { run: { kind: 'idle' }, model, updatedAt, openRequests: 1 });

  assert.deepEqual(sessionView(stored, { repos, backgroundCommands: [], usage, threads: [summary], workspaceState }), {
    id,
    workspace: { id: workspace.id, state: workspaceState },
    environment,
    repos,
    backgroundCommands: [],
    usage,
    threads: [
      {
        id,
        kind: 'primary',
        name: null,
        title: null,
        parentThreadId: null,
        activeConversationId: runtime.conversationId,
        model,
        cwd: null,
        worktree: null,
        run,
        createdAt,
        updatedAt,
        openRequests: 1,
      },
    ],
    createdAt,
    updatedAt,
  });
});

// Captured 2026-11-16: before conversations were addressable, each pointer key held one bare operation ID. Do not edit.
const SINGLE_POINTERS = {
  currentMessage: 'e82d700b-576c-4d17-b2f5-ef33ca24c5e3',
  currentCancellation: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
};

test("a single current-message or current-cancellation pointer reads as the first conversation's", async () => {
  const rows = storage();

  for (const [key, id] of Object.entries(SINGLE_POINTERS)) rows.rows.set(key, id);

  assert.equal(await currentMessageId(rows, '1'), op);
  assert.equal(await currentMessageId(rows, '2'), undefined);
  assert.deepEqual(await currentCancellation(rows, '1'), await readCancellation(rows, run));
  assert.equal(await currentCancellation(rows, '2'), undefined);

  // What the next write stores: the map, with the first conversation's pointer kept beside another's.
  const upgraded = ConversationPointers.parse(SINGLE_POINTERS.currentMessage);
  assert.deepEqual(upgraded, { conversations: { '1': op }, version: 0 });

  const both = { conversations: { ...upgraded.conversations, '2': run }, version: 0 };
  rows.rows.set('currentMessage', ConversationPointers.parse(both));
  assert.equal(await currentMessageId(rows, '1'), op);
  assert.equal(await currentMessageId(rows, '2'), run);
});

// Captured 2026-11-16: the Catalog's rows for sessions made before list rows existed, as `indexSession` stored them,
// the creation under its lookup key and again under its creation-ordered list key. The first is from before versions,
// the second from the current code. Do not edit.
const INDEXED = {
  [`id:${sessionId}`]: V0.plainCreation,
  [`session:2026-11-10T09:30:00.000Z:${sessionId}`]: V0.plainCreation,
  'id:7d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f': {
    request: { operationId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' },
    template: 'cloud-swe',
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    sessionId: '7d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
    workspaceId: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
    createdAt: '2026-11-15T18:00:00.000Z',
    version: 1,
  },
  'session:2026-11-15T18:00:00.000Z:7d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f': {
    request: { operationId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' },
    template: 'cloud-swe',
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    sessionId: '7d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
    workspaceId: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
    createdAt: '2026-11-15T18:00:00.000Z',
    version: 1,
  },
};

test('sessions indexed before list rows are listed once the Catalog starts, without their old list keys', async () => {
  const rows = memoryStorage(new Map(Object.entries(INDEXED)));
  // SAFETY: the fake answers every storage call these functions make.
  const catalog = rows as never;
  const later = '7d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

  await fillSummaries(catalog);
  const { sessions, next } = await listSummaries(catalog, undefined, 10);

  // What the Catalog alone can say about them; each session writes its real row the next time it starts.
  const derived = {
    title: null,
    preview: null,
    run: { kind: 'idle' },
    openRequests: 0,
    activeConversationId: '1',
    activeSubagents: 0,
  };

  assert.deepEqual(sessions, [
    { id: later, ...derived, createdAt: '2026-11-15T18:00:00.000Z', updatedAt: '2026-11-15T18:00:00.000Z' },
    { id: sessionId, ...derived, createdAt: V0.plainCreation.createdAt, updatedAt: V0.plainCreation.createdAt },
  ]);
  assert.equal(next, undefined);
  assert.deepEqual(
    [...rows.rows.keys()].filter((key) => key.startsWith('session:')),
    [],
  );
  assert.ok(await readSessionCreation(rows, later), 'the lookup row stays: a replacement sandbox reads its template');

  // A row the session already wrote is kept; running again finds nothing to do.
  await writeSummary(
    catalog,
    StoredSessionSummary.parse({
      ...derived,
      sessionId,
      title: 'Named',
      createdAt: V0.plainCreation.createdAt,
      updatedAt: '2026-11-16T00:00:00.000Z',
    }),
  );
  rows.rows.set(`session:2026-11-10T09:30:00.000Z:${sessionId}`, V0.plainCreation);
  await fillSummaries(catalog);
  assert.equal((await listSummaries(catalog, undefined, 10)).sessions[0]?.title, 'Named');
});

// Captured 2026-11-17: requests as the code before `afterEntry` stored them, with the version every write stores. Do not
// edit.
const REQUESTS_V0 = {
  question: {
    question: {
      id: '99999999-9999-4999-8999-999999999999',
      questions: [
        {
          question: 'Ship it?',
          header: 'Ship',
          options: [
            { label: 'Yes', description: 'Now' },
            { label: 'No', description: 'Later' },
          ],
          multiSelect: false,
        },
      ],
      createdAt: '2026-11-17T08:00:00.000Z',
      state: 'declined',
      decidedAt: '2026-11-17T08:05:00.000Z',
    },
    delivered: true,
    version: 0,
  },
  secretRequest: {
    request: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      environment: 'dev',
      name: 'OPENAI_API_KEY',
      hosts: ['api.openai.com'],
      header: 'Authorization',
      reason: 'To call the model in tests',
      state: 'declined',
      createdAt: '2026-11-17T08:00:00.000Z',
      decidedAt: '2026-11-17T08:05:00.000Z',
    },
    delivered: false,
    version: 0,
  },
};

test('requests stored before afterEntry, versioned or not, read as filed before every entry', async () => {
  const rows = storage();
  const read = async (key: string, schema: z.ZodType) => readParsed(rows, key, schema);

  const kinds = [
    ['question:', StoredQuestion, V0.questions.map((row) => [row.question.id, row] as const)],
    ['secretRequest:', StoredSecretRequest, V0.secretRequests.map((row) => [row.request.id, row] as const)],
  ] as const;

  for (const [prefix, schema, unversioned] of kinds) {
    for (const [id, row] of unversioned) {
      assert.deepEqual(await read(prefix + id, schema), { ...row, afterEntry: 0, version: 1 }, prefix + id);
    }
  }

  const current = [
    ['question:' + REQUESTS_V0.question.question.id, StoredQuestion, REQUESTS_V0.question],
    ['secretRequest:' + REQUESTS_V0.secretRequest.request.id, StoredSecretRequest, REQUESTS_V0.secretRequest],
  ] as const;

  for (const [key, schema, row] of current) {
    rows.rows.set(key, row);
    assert.deepEqual(await read(key, schema), { ...row, afterEntry: 0, version: 1 }, key);

    // A version-1 row is read as it is, and its afterEntry never reaches a client.
    rows.rows.set(key, { ...row, afterEntry: 12, version: 1 });
    assert.deepEqual(await read(key, schema), { ...row, afterEntry: 12, version: 1 }, key);
  }

  assert.deepEqual((await questionProjection(rows)).at(-1), REQUESTS_V0.question.question);
  assert.deepEqual((await secretRequestProjection(rows)).at(-1), REQUESTS_V0.secretRequest.request);
});

// Captured 2026-11-20 as the first version of background commands writes them. Do not edit: a later change to the kind
// needs an upgrade step that reads these.
const BACKGROUND_V0 = {
  running: {
    id: '9e0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3b',
    command: 'pnpm dev',
    cwd: '/home/user/app',
    conversationId: '1',
    startedAt: '2026-11-20T10:00:00.000Z',
    record: {
      kind: 'running',
      identity: {
        workspaceId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
        operationId: '9e0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3b',
      },
      cancelRequested: false,
      heartbeat: 42,
      lastSeenAt: 1_763_632_860_000,
      output: '  VITE ready\n',
      outputBytes: 13,
    },
    stoppedBy: null,
    checkedAt: '2026-11-20T10:01:00.000Z',
    endedAt: null,
    version: 0,
  },
  stopped: {
    id: 'af0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3c',
    command: 'tail -f server.log',
    cwd: '/home/user/app',
    conversationId: '1',
    startedAt: '2026-11-20T09:00:00.000Z',
    record: {
      kind: 'exited',
      identity: {
        workspaceId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
        operationId: 'af0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3c',
      },
      exitCode: 143,
      termination: 'cancelled',
      output: 'last line\n',
      outputBytes: 10,
    },
    stoppedBy: 'user',
    checkedAt: '2026-11-20T09:30:00.000Z',
    endedAt: '2026-11-20T09:30:00.000Z',
    version: 0,
  },
};

test('background command rows read through the current code and project to the public shape', async () => {
  const rows = memoryStorage(
    new Map(Object.values(BACKGROUND_V0).map((row) => [`background:${row.id}`, row] as const)),
  );

  assert.deepEqual(await readBackground(rows, BACKGROUND_V0.running.id), BACKGROUND_V0.running);
  assert.deepEqual(await readBackground(rows, BACKGROUND_V0.stopped.id), BACKGROUND_V0.stopped);

  const session = fakeSession();
  const common = { cwd: '/home/user/app', conversationId: '1', threadId: session.id };

  assert.deepEqual(await backgroundProjection(rows, session), [
    {
      ...common,
      id: BACKGROUND_V0.running.id,
      command: 'pnpm dev',
      startedAt: BACKGROUND_V0.running.startedAt,
      checkedAt: BACKGROUND_V0.running.checkedAt,
      state: 'running',
      stopping: false,
    },
    {
      ...common,
      id: BACKGROUND_V0.stopped.id,
      command: 'tail -f server.log',
      startedAt: BACKGROUND_V0.stopped.startedAt,
      checkedAt: BACKGROUND_V0.stopped.checkedAt,
      state: 'exited',
      exitCode: 143,
      termination: 'stopped',
      stoppedBy: 'user',
      endedAt: BACKGROUND_V0.stopped.endedAt,
    },
  ]);
});

// Captured 2026-11-28 as the code before threads stored them: a rewound, renamed session, a user's message and a
// server-written one, a cancellation, and a list row. Do not edit.
const THREADLESS = {
  session: {
    id: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    runtime: { conversationId: '231', rewoundAt: '2026-11-27T15:00:00.000Z' },
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    workspace: { id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d' },
    environment: 'dev',
    title: 'Fix the login bug',
    createdAt: '2026-11-27T14:00:00.000Z',
    version: 1,
  },
  message: {
    request: {
      operationId: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
      mode: 'reject',
      text: 'Fix the login bug',
      attachments: ['4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f6a7b8c'],
    },
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    receipt: {
      operationId: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
      sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
      conversationId: '231',
      runId: 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f6a',
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: '2026-11-27T15:01:00.000Z',
    },
    state: 'accepted',
    version: 1,
  },
  answer: {
    request: {
      operationId: 'e3f4a5b6-c7d8-4e9f-8a1b-2c3d4e5f6a7b',
      mode: 'steer',
      text: 'User has answered your questions: "Which cache?"="LRU". You can now continue with the user\'s answers in mind.',
    },
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    receipt: {
      operationId: 'e3f4a5b6-c7d8-4e9f-8a1b-2c3d4e5f6a7b',
      sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
      conversationId: '231',
      runId: 'f4a5b6c7-d8e9-4f0a-9b2c-3d4e5f6a7b8c',
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: '2026-11-27T15:02:00.000Z',
    },
    state: 'accepted',
    system: true,
    version: 1,
  },
  cancel: {
    request: {
      operationId: 'a5b6c7d8-e9f0-4a1b-8c3d-4e5f6a7b8c9d',
      runId: 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f6a',
    },
    messageOperationIds: ['c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f', 'e3f4a5b6-c7d8-4e9f-8a1b-2c3d4e5f6a7b'],
    withdrawnSystemIds: ['e3f4a5b6-c7d8-4e9f-8a1b-2c3d4e5f6a7b'],
    receipt: {
      operationId: 'a5b6c7d8-e9f0-4a1b-8c3d-4e5f6a7b8c9d',
      sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
      conversationId: '231',
      runId: 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f6a',
      action: 'cancel_run',
      status: 'accepted',
      acceptedAt: '2026-11-27T15:03:00.000Z',
      restoredMessages: [],
    },
    state: 'accepted',
    version: 1,
  },
  summary: {
    sessionId: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d',
    activeConversationId: '231',
    title: 'Fix the login bug',
    preview: 'Fixed the token check.',
    run: { kind: 'cancelled', runId: 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f6a' },
    openRequests: 1,
    createdAt: '2026-11-27T14:00:00.000Z',
    updatedAt: '2026-11-27T15:03:00.000Z',
    version: 0,
  },
};

test('rows from before threads read as one primary thread, with each message saying who wrote it', async () => {
  const { session, message, answer, cancel, summary } = THREADLESS;

  const rows = memoryStorage(
    new Map<string, unknown>([
      ['session', session],
      [`message:${message.request.operationId}`, message],
      [`message:${answer.request.operationId}`, answer],
      [`cancel:${cancel.request.operationId}`, cancel],
    ]),
  );

  // The conversation line, its rewind and its title move into the primary thread, whose ID is the session's.
  const { runtime, title, ...kept } = session;
  assert.deepEqual(await readSession(rows), {
    ...kept,
    threads: [
      {
        id: session.id,
        kind: 'primary',
        name: null,
        parentThreadId: null,
        conversationId: runtime.conversationId,
        rewoundAt: runtime.rewoundAt,
        title,
        cwd: null,
        worktree: null,
        createdAt: session.createdAt,
      },
    ],
    version: 2,
  });

  assert.deepEqual(await readMessage(rows, message.request.operationId), { ...message, source: 'user', version: 2 });
  const { system: _system, ...written } = answer;
  assert.deepEqual(await readMessage(rows, answer.request.operationId), { ...written, source: 'system', version: 2 });

  assert.deepEqual(await readCancellation(rows, cancel.request.operationId), {
    ...cancel,
    request: { ...cancel.request, includeSubagents: false },
    version: 2,
  });

  // A list row from before subagents counts none at work.
  const catalog = memoryStorage(new Map([[`activity:${summary.updatedAt}:${summary.sessionId}`, summary]]));
  const { sessions } = await listSummaries(catalog, undefined, 10);
  const { sessionId: id, version: _version, ...shown } = summary;
  assert.deepEqual(sessions, [{ id, ...shown, activeSubagents: 0 }]);
});
