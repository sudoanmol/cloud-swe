import {
  CancelRunRequest,
  CompactRequest,
  ConversationParams,
  CreateSessionRequest,
  CreateSessionResponse,
  EventsQuery,
  ListSessionsQuery,
  ListSessionsResponse,
  OperationParams,
  PageQuery,
  RewindRequest,
  SessionParams,
  SubmitMessageRequest,
  UpdateSessionRequest,
} from '@cloud-swe/protocol';
import { BackgroundCommandParams, BackgroundOutputQuery } from '@cloud-swe/protocol/background';
import { ChangesQuery, RefsQuery } from '@cloud-swe/protocol/changes';
import { AnswerSecretRequest, SecretRequestParams } from '@cloud-swe/protocol/environments';
import { FilePathQuery, FileSearchQuery } from '@cloud-swe/protocol/files';
import { AnswerQuestionRequest, QuestionParams } from '@cloud-swe/protocol/interaction';
import { SearchSessionsQuery, SearchSessionsResponse } from '@cloud-swe/protocol/search';
import type { Context, Hono } from 'hono';
import { z } from 'zod';

import { listDirectory, readFileText, searchFiles } from '../files/browse.ts';
import { readChanges, readRefs } from '../files/changes.ts';
import { inRepo } from '../files/sandbox-reads.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { apiError, parse, parseBody, respond, type Result } from '../lib/errors.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { Services } from '../services.ts';
import type { SessionController } from './controller.ts';
import { createSession } from './create.ts';
import { cursorOf, listSessions, readCursor } from './list.ts';
import { searchSessions } from './search.ts';

type Method = 'GET' | 'POST' | 'PATCH';

type Input<P, S> = { params: P; input: S; c: Context };

// For a route that reads nothing but its path: whatever else is sent is ignored.
const NOTHING = z.unknown();
const SESSION = '/v1/sessions/:sessionId';
const CONVERSATION = `${SESSION}/conversations/:conversationId`;
const BACKGROUND = `${SESSION}/background-commands/:commandId`;

export function sessionRoutes(app: Hono, services: Services): void {
  const { db, sessions } = services;

  /** A route on one session. `input` is its body, or its query for a GET; `status` the answer's when it succeeds. */
  const route = <P extends z.ZodType<{ sessionId: string }>, S extends z.ZodType>(
    method: Method,
    path: string,
    params: P,
    input: S,
    call: (session: SessionController, sent: Input<z.output<P>, z.output<S>>) => Promise<Result<unknown>>,
    status = 200,
  ) =>
    app.on(method, path, async (c) => {
      const named = parse(params, c.req.param());
      const session = sessions.get(named.sessionId);

      if (!session) return apiError('session_not_found');
      const sent = method === 'GET' ? parse(input, c.req.query()) : await parseBody(c, input);
      const result = await call(session, { params: named, input: sent, c });

      // An event stream is a response already.
      return result.ok && result.value instanceof Response ? result.value : respond(result, status);
    });

  app.post('/v1/sessions', async (c) => {
    const request = await parseBody(c, CreateSessionRequest);
    const created = await createSession(services, request);

    if (!created.ok) return respond(created);
    const { session, replay } = created.value;

    return c.json(CreateSessionResponse.parse({ operationId: request.operationId, session }), replay ? 200 : 201);
  });

  // The main list, or with `archived=true` the archived one; each has its own cursors.
  app.get('/v1/sessions', (c) => {
    const { archived, cursor, limit } = parse(ListSessionsQuery, c.req.query());
    const list = archived ? 'archived' : 'activity';
    const page = listSessions(db, list, readCursor(list, cursor), limit);

    return c.json(ListSessionsResponse.parse({ sessions: page.sessions, nextCursor: cursorOf(list, page.next) }));
  });

  // Before the session routes, which would take `search` as a session ID. Every session, archived ones too.
  app.get('/v1/sessions/search', (c) => {
    const { query, cursor, limit } = parse(SearchSessionsQuery, c.req.query());
    const { results, next } = searchSessions(services, query, readCursor('activity', cursor), limit);

    return c.json(SearchSessionsResponse.parse({ results, nextCursor: cursorOf('activity', next) }));
  });

  route('GET', SESSION, SessionParams, NOTHING, (session) => session.session());
  route('POST', `${SESSION}/archive`, SessionParams, NOTHING, (session) => session.update({ archived: true }));
  route('POST', `${SESSION}/unarchive`, SessionParams, NOTHING, (session) => session.update({ archived: false }));
  route('PATCH', SESSION, SessionParams, UpdateSessionRequest, (session, { input }) => session.update(input));

  route(
    'POST',
    `${CONVERSATION}/messages`,
    ConversationParams,
    SubmitMessageRequest,
    (session, { params, input }) => session.submitMessage(params.conversationId, input),
    202,
  );

  route(
    'POST',
    `${CONVERSATION}/cancel`,
    ConversationParams,
    CancelRunRequest,
    (session, { params, input }) => session.cancelRun(params.conversationId, input),
    202,
  );

  route(
    'POST',
    `${CONVERSATION}/compact`,
    ConversationParams,
    CompactRequest,
    (session, { params, input }) => session.compact(params.conversationId, input),
    202,
  );

  route('POST', `${CONVERSATION}/rewind`, ConversationParams, RewindRequest, (session, { params, input }) =>
    session.rewind(params.conversationId, input),
  );

  route('GET', `${CONVERSATION}/snapshot`, ConversationParams, NOTHING, (session, { params }) =>
    session.snapshot(params.conversationId),
  );

  route('GET', `${CONVERSATION}/history`, ConversationParams, PageQuery, (session, { params, input }) =>
    session.history(params.conversationId, input),
  );

  // EventSource sends the newest ID it saw on its own reconnects, which is newer than the URL it was opened with.
  route('GET', `${CONVERSATION}/events`, ConversationParams, EventsQuery, (session, { params, input, c }) =>
    session.events(params.conversationId, c.req.header('Last-Event-ID') || input.after),
  );

  // A receipt of any conversation of the session; the receipt names which.
  route('GET', `${SESSION}/operations/:operationId`, OperationParams, NOTHING, (session, { params }) =>
    session.receipt(params.operationId),
  );

  route(
    'POST',
    `${SESSION}/questions/:questionId`,
    QuestionParams,
    AnswerQuestionRequest,
    (session, { params, input }) => session.answerQuestion(params.questionId, input),
  );

  // The value goes from this request to the environment; the session keeps only the outcome.
  route(
    'POST',
    `${SESSION}/secret-requests/:requestId`,
    SecretRequestParams,
    AnswerSecretRequest,
    (session, { params, input }) => session.answerSecretRequest(params.requestId, input),
  );

  route('GET', `${BACKGROUND}/output`, BackgroundCommandParams, BackgroundOutputQuery, (session, { params, input }) =>
    session.backgroundOutput(params.commandId, input.offset),
  );

  // No body: stopping twice is the same as once.
  route('POST', `${BACKGROUND}/stop`, BackgroundCommandParams, NOTHING, (session, { params }) =>
    session.stopBackground(params.commandId),
  );

  // Read-only looks into the sandbox.
  const look = <Q extends z.ZodType>(
    path: string,
    query: Q,
    read: (sandbox: Sandbox, query: z.output<Q>, store: SessionStore) => Promise<Result<unknown>>,
  ) =>
    route('GET', `${SESSION}/${path}`, SessionParams, query, (session, { input }) =>
      session.sandboxRead((sandbox, store) => read(sandbox, input, store)),
    );

  look('files', FilePathQuery, (sandbox, { path }) => listDirectory(sandbox, path));
  look('files/search', FileSearchQuery, (sandbox, { query }) => searchFiles(sandbox, query));
  look('files/content', FilePathQuery, (sandbox, { path }) => readFileText(sandbox, path));
  look('changes', ChangesQuery, (sandbox, query, store) =>
    inRepo(store, query.repo, (repo) => readChanges(sandbox, repo, query)),
  );
  look('changes/refs', RefsQuery, (sandbox, query, store) =>
    inRepo(store, query.repo, (repo) => readRefs(sandbox, repo)),
  );
}
