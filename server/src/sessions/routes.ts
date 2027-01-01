import {
  CancelRunRequest,
  ConversationParams,
  CreateSessionRequest,
  CreateSessionResponse,
  ListSessionsQuery,
  ListSessionsResponse,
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
import { z } from 'zod';

import { isScript } from '../account/sign-in.ts';
import { listDirectory, readFileText, searchFiles } from '../files/browse.ts';
import { readChanges, readRefs } from '../files/changes.ts';
import { inRepo } from '../files/sandbox-reads.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { apiError, parse, respond, type Result } from '../lib/errors.ts';
import { type Handler, parseBody, queryOf, readJson, type Routes } from '../lib/http.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { Services } from '../services.ts';
import type { SessionController } from './controller.ts';
import { createSession } from './create.ts';
import { cursorOf, listSessions, readCursor } from './list.ts';
import { searchSessions } from './search.ts';

type Input<P, S> = { params: P; input: S };

// For a route that reads nothing but its path: whatever else is sent is ignored.
const NOTHING = z.unknown();
const SESSION = '/v1/sessions/:sessionId';
const CONVERSATION = `${SESSION}/conversations/:conversationId`;
const BACKGROUND = `${SESSION}/background-commands/:commandId`;

export function sessionRoutes(services: Services): Routes {
  const { db, sessions } = services;

  /** A route on one session. `input` is its body, or its query for a GET; `status` the answer's when it succeeds. */
  const on =
    <P extends z.ZodType<{ sessionId: string }>, S extends z.ZodType>(
      params: P,
      input: S,
      call: (session: SessionController, sent: Input<z.output<P>, z.output<S>>) => Promise<Result<unknown>>,
      status = 200,
    ): Handler =>
    async (request) => {
      const named = parse(params, request.params);
      const sent = request.method === 'GET' ? queryOf(request) : await readJson(request);
      const session = sessions.get(named.sessionId);

      if (!session) return apiError('session_not_found');
      const result = await call(session, { params: named, input: parse(input, sent) });

      return respond(result, status);
    };

  /** A read-only look into the sandbox. */
  const look = <Q extends z.ZodType>(
    query: Q,
    read: (sandbox: Sandbox, query: z.output<Q>, store: SessionStore) => Promise<Result<unknown>>,
  ) => ({
    GET: on(SessionParams, query, (session, { input }) =>
      session.sandboxRead((sandbox, store) => read(sandbox, input, store)),
    ),
  });

  return {
    '/v1/sessions': {
      async POST(request) {
        const asked = await parseBody(request, CreateSessionRequest);
        const created = await createSession(services, asked, { isTest: isScript(request) || undefined });

        if (!created.ok) return respond(created);
        const { session, replay } = created.value;
        const answer = CreateSessionResponse.parse({ operationId: asked.operationId, session });

        return Response.json(answer, { status: replay ? 200 : 201 });
      },
      // The main list, or with `settled=true` the settled one; each has its own cursors.
      GET(request) {
        const { settled, cursor, limit, repo } = parse(ListSessionsQuery, queryOf(request));
        const list = settled ? 'settled' : 'activity';
        const page = listSessions(db, list, {
          after: readCursor(list, cursor),
          limit,
          repo: repo === 'none' ? null : repo,
        });

        return Response.json(
          ListSessionsResponse.parse({ sessions: page.sessions, nextCursor: cursorOf(list, page.next) }),
        );
      },
    },

    // Every session, settled ones too.
    '/v1/sessions/search': {
      GET(request) {
        const { query, cursor, limit } = parse(SearchSessionsQuery, queryOf(request));
        const { results, next } = searchSessions(services, query, readCursor('activity', cursor), limit);

        return Response.json(SearchSessionsResponse.parse({ results, nextCursor: cursorOf('activity', next) }));
      },
    },

    [SESSION]: {
      GET: on(SessionParams, NOTHING, (session) => session.session()),
      PATCH: on(SessionParams, UpdateSessionRequest, (session, { input }) => session.update(input)),
      // Its subagents go with it.
      async DELETE(request) {
        const { sessionId } = parse(SessionParams, request.params);
        const deleted = await sessions.remove(sessionId);
        if (!deleted.ok) return respond(deleted);
        services.sweepSoon();

        return new Response(null, { status: 204 });
      },
    },
    [`${SESSION}/settle`]: { POST: on(SessionParams, NOTHING, (session) => session.update({ settled: true })) },
    [`${SESSION}/unsettle`]: { POST: on(SessionParams, NOTHING, (session) => session.update({ settled: false })) },

    [`${CONVERSATION}/messages`]: {
      POST: on(
        ConversationParams,
        SubmitMessageRequest,
        (session, { params, input }) => session.submitMessage(params.conversationId, input),
        202,
      ),
    },
    [`${CONVERSATION}/cancel`]: {
      POST: on(
        ConversationParams,
        CancelRunRequest,
        (session, { params, input }) => session.cancelRun(params.conversationId, input),
        202,
      ),
    },
    [`${CONVERSATION}/rewind`]: {
      POST: on(ConversationParams, RewindRequest, (session, { params, input }) =>
        session.rewind(params.conversationId, input),
      ),
    },
    [`${CONVERSATION}/history`]: {
      GET: on(ConversationParams, PageQuery, (session, { params, input }) =>
        session.history(params.conversationId, input),
      ),
    },

    [`${SESSION}/questions/:questionId`]: {
      POST: on(QuestionParams, AnswerQuestionRequest, (session, { params, input }) =>
        session.answerQuestion(params.questionId, input),
      ),
    },
    // The value goes from this request to the environment; the session keeps only the outcome.
    [`${SESSION}/secret-requests/:requestId`]: {
      POST: on(SecretRequestParams, AnswerSecretRequest, (session, { params, input }) =>
        session.answerSecretRequest(params.requestId, input),
      ),
    },

    [`${BACKGROUND}/output`]: {
      GET: on(BackgroundCommandParams, BackgroundOutputQuery, (session, { params, input }) =>
        session.backgroundOutput(params.commandId, input.offset),
      ),
    },
    // No body: stopping twice is the same as once.
    [`${BACKGROUND}/stop`]: {
      POST: on(BackgroundCommandParams, NOTHING, (session, { params }) => session.stopBackground(params.commandId)),
    },

    [`${SESSION}/files`]: look(FilePathQuery, (sandbox, { path }) => listDirectory(sandbox, path)),
    [`${SESSION}/files/search`]: look(FileSearchQuery, (sandbox, { query }) => searchFiles(sandbox, query)),
    [`${SESSION}/files/content`]: look(FilePathQuery, (sandbox, { path }) => readFileText(sandbox, path)),
    [`${SESSION}/changes`]: look(ChangesQuery, (sandbox, query, store) =>
      inRepo(store, query.repo, (repo) => readChanges(sandbox, repo, query)),
    ),
    [`${SESSION}/changes/refs`]: look(RefsQuery, (sandbox, query, store) =>
      inRepo(store, query.repo, (repo) => readRefs(sandbox, repo)),
    ),
  };
}
