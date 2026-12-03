/**
 * Path: server/test/stored-records.test.ts
 * Used by: pnpm test.
 * Purpose: Rows exactly as production stored them, from before records were versioned (version 0) and before each later upgrade, read through the current code, upgrade on read, and project to the public shapes clients get.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse, CreateSessionRequest, OperationReceipt } from '@cloud-swe/protocol';
import * as protocolStorage from '@cloud-swe/protocol/storage';
import {
  ConversationPointers,
  isStoredRecord,
  repoView,
  RewindOperation,
  SessionCreation,
  sessionView,
  StoredAttachment,
  StoredFileDeletes,
  StoredQuestion,
  StoredSecretRequest,
  StoredSessionSummary,
  StoredSignInCode,
  StoredUploads,
} from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { readAccess } from '../src/git/access.ts';
import { readRepos } from '../src/git/repos.ts';
import { backgroundProjection, readBackground } from '../src/sandbox/background.ts';
import {
  fillSummaries,
  listDeletions,
  listSummaries,
  readCreation,
  readSessionCreation,
  readWorkspace,
  writeSummary,
} from '../src/sessions/catalog-store.ts';
import { sameRequest } from '../src/sessions/idempotency.ts';
import { readParsed, reading } from '../src/storage.ts';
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
import { memoryStorage } from './fakes.ts';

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

  // Version 1 added the title and version 2 archiving; the public-only fields drop out.
  assert.deepEqual(await readSession(rows), {
    id: sessionId,
    runtime: V0.session.runtime,
    model: V0.session.model,
    workspace: { id: V0.session.workspace.id },
    environment: 'dev',
    title: null,
    archivedAt: null,
    createdAt: V0.session.createdAt,
    version: 2,
  });

  // Version 1 lifted the template and model out of the request, which keeps what the client sent.
  // Version 2 gave the granted model an effort: every session before it ran at `high`.
  const lifted = { template: 'cloud-swe', model: { ...V0.creation.request.model, effort: 'high' }, version: 2 };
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

  // Version 1 put the conversation on receipts: before then every session had only Pi's root conversation.
  const root = { conversationId: '1' };
  // A message no longer keeps the model it was sent with (2026-12-02): a retry is matched by its request alone.
  const { model: _sentWith, ...sent } = V0.message;
  const message = await readMessage(rows, op);
  assert.deepEqual(message, { ...sent, receipt: { ...V0.message.receipt, ...root }, version: 1 });
  assert.deepEqual(OperationReceipt.parse(message?.receipt), { ...V0.message.receipt, ...root });

  const { model: _followedWith, ...followUp } = V0.followUp;

  assert.deepEqual(await readMessage(rows, run), {
    ...followUp,
    receipt: { ...V0.followUp.receipt, ...root },
    version: 1,
  });

  const cancel = await readCancellation(rows, run);
  assert.deepEqual(cancel, { ...V0.cancel, receipt: { ...V0.cancel.receipt, ...root }, version: 1 });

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
  await writeSession(rows, { ...upgraded, title: 'Named' });

  assert.deepEqual(rows.rows.get('session'), { ...upgraded, title: 'Named' });
  assert.equal((await readSession(rows))?.title, 'Named');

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

  // The session as a client sees it: its active conversation, no provider, capabilities, approvals or pull requests, and
  // no title yet.
  const { runtime, capabilities: _capabilities, approvals: _approvals, pullRequests: _pulls, ...shown } = V0.session;
  const { id: _id, workspace, environment: _environment, createdAt: _createdAt, ...old } = shown;
  // The model's effort is read live from Pi, like the run.
  const live = { ...old, model: { ...old.model, effort: 'high' as const } };
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const usage = { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } };

  assert.deepEqual(sessionView(stored, { ...live, run: { kind: 'idle' }, usage, workspaceState }), {
    ...shown,
    model: live.model,
    title: null,
    archivedAt: null,
    activeConversationId: runtime.conversationId,
    backgroundCommands: [],
    usage,
    workspace: { id: workspace.id, state: workspaceState },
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
  const { sessions, next } = await listSummaries(catalog, 'activity', undefined, 10);

  // What the Catalog alone can say about them; each session writes its real row the next time it starts.
  const derived = {
    title: null,
    preview: null,
    run: { kind: 'idle' },
    openRequests: 0,
    activeConversationId: '1',
    baseRepo: null,
    archivedAt: null,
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
  assert.equal((await listSummaries(catalog, 'activity', undefined, 10)).sessions[0]?.title, 'Named');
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

  const common = { cwd: '/home/user/app', conversationId: '1' };

  assert.deepEqual(await backgroundProjection(rows), [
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

// Captured 2026-11-28 as the first version of the file-delete outbox writes it. Do not edit: a later change to the kind
// needs an upgrade step that reads this.
const FILE_DELETES_V0 = {
  keys: [
    '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d/1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e/model/2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f',
    '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d/1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e/original/3d4e5f6a-7b8c-4d9e-8f0a-2b3c4d5e6f7a',
  ],
  version: 0,
};

test('a file-delete outbox row reads through the current code', async () => {
  const rows = memoryStorage(new Map([['pending-file-deletes', FILE_DELETES_V0]]));

  assert.deepEqual(await readParsed(rows, 'pending-file-deletes', StoredFileDeletes), FILE_DELETES_V0);
});

// Captured 2026-11-28 as the code before archiving stored them: a renamed session (version 1), its list row in the
// Catalog (version 0), and the first version of a deletion's tombstone. Do not edit.
const BEFORE_ARCHIVING = {
  session: {
    id: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
    runtime: { conversationId: '2', rewoundAt: '2026-11-20T12:00:00.000Z' },
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    workspace: { id: '6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c' },
    environment: null,
    title: 'Fix the parser',
    createdAt: '2026-11-20T10:00:00.000Z',
    version: 1,
  },
  summary: {
    sessionId: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
    activeConversationId: '2',
    title: 'Fix the parser',
    preview: 'All tests pass now',
    run: { kind: 'completed', runId: '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d' },
    openRequests: 1,
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T12:30:00.000Z',
    version: 0,
  },
  deletion: {
    sessionId: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
    requestedAt: '2026-12-28T10:00:00.000Z',
    tornDownAt: '2026-12-28T10:00:00.420Z',
    completedAt: null,
    version: 0,
  },
};

test('sessions and list rows from before archiving read as unarchived, and a tombstone reads as stored', async () => {
  const { session, summary, deletion } = BEFORE_ARCHIVING;

  const rows = memoryStorage(
    new Map<string, unknown>([
      ['session', session],
      [`activity:${summary.updatedAt}:${summary.sessionId}`, summary],
      [`summary:${summary.sessionId}`, `activity:${summary.updatedAt}:${summary.sessionId}`],
      [`deleted:${deletion.sessionId}`, deletion],
    ]),
  );

  // SAFETY: the fake answers every storage call these functions make.
  const catalog = rows as never;

  assert.deepEqual(await readSession(rows), { ...session, archivedAt: null, version: 2 });
  const upgraded = { ...summary, archivedAt: null, baseRepo: null, version: 2 };
  assert.deepEqual(reading(StoredSessionSummary).parse(summary), upgraded);

  const { sessionId: id, version: _version, ...shown } = summary;
  assert.deepEqual((await listSummaries(catalog, 'activity', undefined, 10)).sessions, [
    { ...shown, id, archivedAt: null, baseRepo: null },
  ]);
  assert.deepEqual(await listSummaries(catalog, 'archived', undefined, 10), { sessions: [], next: undefined });

  assert.deepEqual(await listDeletions(catalog), [deletion]);
});

// Captured 2026-12-02: a creation and a list row as the code before efforts and `baseRepo` stored them. Do not edit.
const BEFORE_EFFORT = {
  creation: {
    request: {
      operationId: '0d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a',
      repo: { url: 'https://github.com/octo/hello', branch: 'main' },
      model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    },
    template: 'cloud-swe',
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    sessionId: '1e2f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b',
    workspaceId: '2f3a4b5c-6d7e-4f8a-9b0c-1d2e3f4a5b6c',
    createdAt: '2026-12-01T09:00:00.000Z',
    version: 1,
  },
  summary: {
    sessionId: '1e2f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b',
    activeConversationId: '1',
    title: 'Fix the login bug',
    preview: 'Done: the token check now allows the last millisecond',
    run: { kind: 'idle' },
    openRequests: 0,
    archivedAt: null,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:20:00.000Z',
    version: 1,
  },
};

test('a creation from before efforts starts at high, and a list row from before baseRepo shows none', async () => {
  const { creation, summary } = BEFORE_EFFORT;

  const rows = memoryStorage(
    new Map<string, unknown>([
      [`id:${creation.sessionId}`, creation],
      [`activity:${summary.updatedAt}:${summary.sessionId}`, summary],
      [`summary:${summary.sessionId}`, `activity:${summary.updatedAt}:${summary.sessionId}`],
    ]),
  );

  const effort = { ...creation.model, effort: 'high' };
  assert.deepEqual(await readSessionCreation(rows, creation.sessionId), { ...creation, model: effort, version: 2 });

  // A retry of that creation with the same body is still the same request.
  const resent = SessionCreation.shape.request.parse(CreateSessionRequest.parse(creation.request));
  assert.ok(sameRequest(SessionCreation.shape.request.parse(creation.request), resent));

  const { sessions } = await listSummaries(rows, 'activity', undefined, 10);
  const { sessionId: id, version: _version, ...shown } = summary;
  assert.deepEqual(sessions, [{ ...shown, id, baseRepo: null }]);
});

// Captured 2026-12-01 for the four remaining version-0 stored record kinds. Do not edit: a later change to any of
// these kinds needs an upgrade step that reads them.
const REMAINING_V0 = {
  rewind: {
    request: {
      operationId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
      conversationId: '1',
      before: '4',
    },
    receipt: {
      operationId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
      sessionId: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
      conversationId: '2',
      action: 'rewind_conversation',
      status: 'accepted',
      acceptedAt: '2026-12-01T10:00:00.000Z',
    },
    version: 0,
  },
  attachment: {
    model: {
      key: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b/2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e/model/3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
      mediaType: 'image/png',
      bytes: 1234,
      md5: '0123456789abcdef0123456789abcdef',
    },
    sent: false,
    version: 0,
  },
  uploads: {
    ids: ['2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'],
    version: 0,
  },
  signInCode: {
    codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    token: 'opaque-session-token',
    expiresAt: 1_796_119_200_000,
    version: 0,
  },
};

const COVERED_STORED_RECORDS = new Set([
  'StoredSession',
  'SessionCreation',
  'WorkspaceEntry',
  'MessageOperation',
  'CancelOperation',
  'RewindOperation',
  'StoredAttachment',
  'StoredUploads',
  'StoredFileDeletes',
  'GitAccess',
  'StoredRepo',
  'StoredQuestion',
  'StoredSecretRequest',
  'StoredSessionSummary',
  'StoredSessionDeletion',
  'StoredBackgroundCommand',
  'StoredSignInCode',
]);

test('rewind, attachment, upload list and sign-in code rows read through the current code, and every stored record kind has a fixture', async () => {
  const rows = memoryStorage(
    new Map<string, unknown>([
      [`rewind:${REMAINING_V0.rewind.request.operationId}`, REMAINING_V0.rewind],
      ['attachment:2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e', REMAINING_V0.attachment],
      ['uploads', REMAINING_V0.uploads],
      ['signin:code-1', REMAINING_V0.signInCode],
    ]),
  );

  assert.deepEqual(
    await readParsed(rows, `rewind:${REMAINING_V0.rewind.request.operationId}`, RewindOperation),
    REMAINING_V0.rewind,
  );
  assert.deepEqual(
    await readParsed(rows, 'attachment:2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e', StoredAttachment),
    REMAINING_V0.attachment,
  );
  assert.deepEqual(await readParsed(rows, 'uploads', StoredUploads), REMAINING_V0.uploads);
  assert.deepEqual(await readParsed(rows, 'signin:code-1', StoredSignInCode), REMAINING_V0.signInCode);

  // Every versioned stored-record schema exported from @cloud-swe/protocol/storage must have a fixture in this file.
  const exportedKinds = Object.entries(protocolStorage)
    .filter(([, value]) => isStoredRecord(value))
    .map(([name]) => name)
    .toSorted();

  const missing = exportedKinds.filter((name) => !COVERED_STORED_RECORDS.has(name));
  assert.deepEqual(missing, [], `add stored-record fixtures for: ${missing.join(', ')}`);
  assert.ok(exportedKinds.length >= 17, 'found all exported storedRecord schemas');
});
