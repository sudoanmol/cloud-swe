/**
 * Path: server/src/sessions/routes.ts
 * Used by: server/src/app.ts.
 * Purpose: Every /v1/sessions route but the attachments': checks what a client sent, and hands it to the lists, to creation, or to the session's controller. An unknown session is 404 before any refusal of the body or query.
 */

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
import type { z } from 'zod';

import { apiError, respond, type Result } from '../errors.ts';
import type { Services } from '../services.ts';
import type { SessionController } from './controller.ts';
import { createSession } from './create.ts';
import { cursorOf, listSessions, readCursor } from './list.ts';
import type { SandboxRead } from './sandbox-reads.ts';
import { searchSessions } from './search.ts';

type Method = 'GET' | 'POST' | 'PATCH';

type Input<P, S> = { params: P; input: S; c: Context };

const SESSION = '/v1/sessions/:sessionId';

const CONVERSATION = `${SESSION}/conversations/:conversationId`;

const BACKGROUND = `${SESSION}/background-commands/:commandId`;

export function sessionRoutes(app: Hono, services: Services): void {
  const { db, sessions } = services;

  /** A route on one session that sends nothing but its path. */
  const act = <P extends z.ZodType<{ sessionId: string }>>(
    method: Method,
    path: string,
    schema: P,
    call: (session: SessionController, params: z.output<P>) => Promise<Result<unknown>>,
  ) =>
    app.on(method, path, async (c) => {
      const params = schema.safeParse(c.req.param());

      if (!params.success) return apiError('invalid_request');
      const session = sessions.get(params.data.sessionId);

      return session ? respond(await call(session, params.data)) : apiError('session_not_found');
    });

  /** A route on one session that also sends a body, or a query for a GET. `status` is the answer's when it succeeds. */
  const send = <P extends z.ZodType<{ sessionId: string }>, S extends z.ZodType>(
    method: Method,
    path: string,
    { params: paramsSchema, input: inputSchema, status }: { params: P; input: S; status?: number },
    call: (session: SessionController, input: Input<z.output<P>, z.output<S>>) => Promise<Result<unknown>>,
  ) =>
    app.on(method, path, async (c) => {
      const params = paramsSchema.safeParse(c.req.param());

      if (!params.success) return apiError('invalid_request');
      const session = sessions.get(params.data.sessionId);

      if (!session) return apiError('session_not_found');
      const input = inputSchema.safeParse(method === 'GET' ? c.req.query() : await c.req.json().catch(() => null));

      if (!input.success) return apiError('invalid_request');
      const result = await call(session, { params: params.data, input: input.data, c });

      // An event stream is a response already.
      return result.ok && result.value instanceof Response ? result.value : respond(result, status);
    });

  app.post('/v1/sessions', async (c) => {
    const parsed = CreateSessionRequest.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) return apiError('invalid_request');
    const created = await createSession(services, parsed.data);

    if (!created.ok) return respond(created);
    const { session, replay } = created.value;
    const { operationId } = parsed.data;

    return c.json(CreateSessionResponse.parse({ operationId, session }), replay ? 200 : 201);
  });

  // The main list, or with `archived=true` the archived one; each has its own cursors.
  app.get('/v1/sessions', (c) => {
    const parsed = ListSessionsQuery.safeParse(c.req.query());

    if (!parsed.success) return apiError('invalid_request');
    const { archived, cursor, limit } = parsed.data;
    const list = archived ? 'archived' : 'activity';
    const after = cursor === undefined ? undefined : readCursor(list, cursor);

    if (cursor !== undefined && !after) return apiError('invalid_cursor');
    const page = listSessions(db, list, after, limit);

    return c.json(ListSessionsResponse.parse({ sessions: page.sessions, nextCursor: cursorOf(list, page.next) }));
  });

  // Before the session routes, which would take `search` as a session ID. Every session, archived ones too.
  app.get('/v1/sessions/search', (c) => {
    const parsed = SearchSessionsQuery.safeParse(c.req.query());

    if (!parsed.success) return apiError('invalid_request');
    const { query, cursor, limit } = parsed.data;
    const after = cursor === undefined ? undefined : readCursor('activity', cursor);

    if (cursor !== undefined && !after) return apiError('invalid_cursor');
    const { results, next } = searchSessions(db, query, after, limit);

    return c.json(SearchSessionsResponse.parse({ results, nextCursor: cursorOf('activity', next) }));
  });

  act('GET', SESSION, SessionParams, (session) => session.session());
  act('POST', `${SESSION}/archive`, SessionParams, (session) => session.update({ archived: true }));
  act('POST', `${SESSION}/unarchive`, SessionParams, (session) => session.update({ archived: false }));

  send('PATCH', SESSION, { params: SessionParams, input: UpdateSessionRequest }, (session, { input }) =>
    session.update(input),
  );

  send(
    'POST',
    `${CONVERSATION}/messages`,
    { params: ConversationParams, input: SubmitMessageRequest, status: 202 },
    (session, { params, input }) => session.submitMessage(params.conversationId, input),
  );

  send(
    'POST',
    `${CONVERSATION}/cancel`,
    { params: ConversationParams, input: CancelRunRequest, status: 202 },
    (session, { params, input }) => session.cancelRun(params.conversationId, input),
  );

  send(
    'POST',
    `${CONVERSATION}/compact`,
    { params: ConversationParams, input: CompactRequest, status: 202 },
    (session, { params, input }) => session.compact(params.conversationId, input),
  );

  send(
    'POST',
    `${CONVERSATION}/rewind`,
    { params: ConversationParams, input: RewindRequest },
    (session, { params, input }) => session.rewind(params.conversationId, input),
  );

  act('GET', `${CONVERSATION}/snapshot`, ConversationParams, (session, { conversationId }) =>
    session.snapshot(conversationId),
  );

  send(
    'GET',
    `${CONVERSATION}/history`,
    { params: ConversationParams, input: PageQuery },
    (session, { params, input }) => session.history(params.conversationId, input),
  );

  // EventSource sends the newest ID it saw on its own reconnects, which is newer than the URL it was opened with.
  send(
    'GET',
    `${CONVERSATION}/events`,
    { params: ConversationParams, input: EventsQuery },
    (session, { params, input, c }) =>
      session.events(params.conversationId, c.req.header('Last-Event-ID') || input.after),
  );

  // A receipt of any conversation of the session; the receipt names which.
  act('GET', `${SESSION}/operations/:operationId`, OperationParams, (session, { operationId }) =>
    session.receipt(operationId),
  );

  send(
    'POST',
    `${SESSION}/questions/:questionId`,
    { params: QuestionParams, input: AnswerQuestionRequest },
    (session, { params, input }) => session.answerQuestion(params.questionId, input),
  );

  // The value goes from this request to the environment; the session keeps only the outcome.
  send(
    'POST',
    `${SESSION}/secret-requests/:requestId`,
    { params: SecretRequestParams, input: AnswerSecretRequest },
    (session, { params, input }) => session.answerSecretRequest(params.requestId, input),
  );

  send(
    'GET',
    `${BACKGROUND}/output`,
    { params: BackgroundCommandParams, input: BackgroundOutputQuery },
    (session, { params: { commandId }, input: { offset } }) =>
      session.background({ kind: 'output', commandId, offset }),
  );

  // No body: stopping twice is the same as once.
  act('POST', `${BACKGROUND}/stop`, BackgroundCommandParams, (session, { commandId }) =>
    session.background({ kind: 'stop', commandId }),
  );

  // Read-only looks into the sandbox.
  const look = <Q extends z.ZodType>(path: string, query: Q, read: (query: z.output<Q>) => SandboxRead) =>
    send('GET', `${SESSION}/${path}`, { params: SessionParams, input: query }, (session, { input }) =>
      session.sandboxRead(read(input)),
    );

  look('files', FilePathQuery, ({ path }) => ({ kind: 'list', path }));
  look('files/search', FileSearchQuery, ({ query }) => ({ kind: 'search', query }));
  look('files/content', FilePathQuery, ({ path }) => ({ kind: 'content', path }));
  look('changes', ChangesQuery, (query) => ({ kind: 'changes', query }));
  look('changes/refs', RefsQuery, ({ repo }) => ({ kind: 'refs', repo }));
}
