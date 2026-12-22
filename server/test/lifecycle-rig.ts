/**
 * Path: server/test/lifecycle-rig.ts
 * Used by: server/test/{anthropic-live.test,archive.test,attachments.test,background-recovery.test,background.test,codemode.test,command-outage.test,command-recovery.test,compaction.test,controls.test,credentials.test,delta-stream.test,environment-delivery.test,event-frames.test,git-env,github-access.test,github-live.test,held-rig,interaction.test,lifecycle.test,long-response.test,messages.test,model-choice.test,model-errors.test,native-content.test,provider-live.test,queue-full.test,rewind.test,sandbox-cap.test,sandbox-sweep.test,sandbox-wake.test,secret-requests.test,sent-marks.test,session-delete.test,session-list.test,session-search.test,session-title.test,sessions.test,sse-disconnect.test,tool-events.test,tool-images.test,tools.test,transcript.test,two-clients.test,web.test}.ts.
 * Purpose: A server with an interceptable sandbox and model, for lifecycle tests.
 */

import assert from 'node:assert/strict';

import {
  CreateSessionResponse,
  HistoryResponse,
  ListSessionsResponse,
  OperationReceipt,
  RewindReceipt,
  Session,
  Snapshot,
} from '@cloud-swe/protocol';

import { SessionStore } from '../src/session-store.ts';
import { DockerCreate, DockerWorkspaceInfo } from '../src/workspaces/docker.ts';
import { changeWorkspace } from '../src/workspaces/store.ts';
import { sessionEvents } from './event-stream.ts';
import { modelAnswer, titleAnswer, titledMessage } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, callApi, headers, type Json, model, runEnded, waitFor } from './rig.ts';
import { DOCKER, realFetch, type Settings, testServer } from './server.ts';

// `host` and `authorization` let a test answer a fake upstream, such as a network-secret provider.
export type SandboxRequest = {
  method: string;
  path: string;
  search: string;
  body: string;
  host: string;
  authorization: string | null;
};

const { DOCKER_SANDBOX_URL: SANDBOX_URL, DOCKER_SANDBOX_TOKEN: SANDBOX_TOKEN } = DOCKER;

/** Returning a response replaces the sandbox's own answer; `forward` sends the request on first. */
export type Intercept = (
  request: SandboxRequest,
  forward: () => Promise<Response>,
) => Response | undefined | Promise<Response | undefined>;

/** Answers a model request, given its body. */
export type Answer = (body: string, request: Request) => Response | Promise<Response>;

/**
 * A server under test with a scripted model and the Docker sandbox double behind an interceptor. Lifecycle settings go
 * in `settings`; `restart()` opens the same data again. The GitHub App is installed nowhere unless a test answers for it.
 */
export async function lifecycleRig(settings: Record<string, string> = {}) {
  const bodies: string[] = [];
  // Title requests, kept apart so `bodies` holds only the agent's.
  const titleBodies: string[] = [];
  let titleAnswerOf: Answer | undefined;
  const log: SandboxRequest[] = [];
  let next: readonly Call[] = [];
  let answer: Answer | undefined;
  let intercept: Intercept = () => undefined;

  /** The scripted model's answer to a request. */
  const answerModel = async (request: Request): Promise<Response> => {
    const body = await request.text();
    const titled = titledMessage(body);

    if (titled !== undefined) {
      titleBodies.push(body);

      return titleAnswerOf ? titleAnswerOf(body, request) : titleAnswer(titled);
    }

    bodies.push(body);

    if (answer) return answer(body, request);
    const calls = next;
    next = [];

    return modelAnswer(model.id, calls);
  };

  const outbound = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);

    if (url.hostname === 'api.anthropic.com') return answerModel(request);
    const body = request.method === 'GET' ? '' : await request.text();

    const entry = {
      method: request.method,
      path: url.pathname,
      search: url.search,
      body,
      host: url.hostname,
      authorization: request.headers.get('authorization'),
    };

    log.push(entry);

    const forward = () =>
      realFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: body || undefined,
        signal: request.signal,
      });

    const intercepted = await intercept(entry, forward);

    if (intercepted) return intercepted;

    if (url.hostname === 'api.github.com') return Response.json([]);

    return url.origin === new URL(SANDBOX_URL).origin ? forward() : undefined;
  };

  let current: Settings = {
    WORKSPACE_TEMPLATES: 'base,other',
    ...DOCKER,
    ANTHROPIC_API_KEY: 'fake-key',
    ...settings,
  };

  const server = await testServer(current, outbound);

  const api = (path: string, body?: Json, method = 'POST') =>
    callApi(server.url('/'), path, body ? method : 'GET', body);

  // Straight to the double, past the interceptor.
  const box = (id: string, action = '', init: RequestInit = {}) =>
    realFetch(new URL(`/workspaces/${id}${action}`, SANDBOX_URL), {
      ...init,
      headers: { Authorization: 'Bearer ' + SANDBOX_TOKEN, 'Content-Type': 'application/json' },
    });

  const sandbox = (id: string, action: string, body?: string, method = body === undefined ? 'GET' : 'POST') =>
    box(id, action, { method, body });

  const session = async (id: string) => Session.parse(await (await api(`/v1/sessions/${id}`)).json());

  // A conversation's routes; the session's first conversation unless another is named.
  const conversation = (id: string, conversationId = '1') => `/v1/sessions/${id}/conversations/${conversationId}`;

  const rig = {
    bodies,
    titleBodies,
    log,
    api,
    session,
    sandbox,
    conversation,
    events: (id: string, conversationId?: string) =>
      sessionEvents(new URL(conversation(id, conversationId) + '/events', server.url('/')), headers),
    /** Replaces the scripted model's answers until cleared. */
    setAnswer: (fn: Answer | undefined) => {
      answer = fn;
    },
    /** Answers title requests until cleared; the scripted title model answers them otherwise. */
    setTitleAnswer: (fn: Answer | undefined) => {
      titleAnswerOf = fn;
    },
    setIntercept: (fn: Intercept) => {
      intercept = fn;
    },
    /** The sandbox double's own view: its state, or `deleted` for a 404. */
    boxState: async (id: string) => {
      const response = await sandbox(id, '');

      return response.status === 404 ? 'deleted' : DockerWorkspaceInfo.parse(await response.json()).state;
    },
    /** The server's own ID, as its first sandbox create sent it to the double. */
    installationId: () =>
      DockerCreate.parse(JSON.parse(rig.requests('PUT', /^\/workspaces\/[^/]+$/)[0]?.body ?? '')).installationId,
    /** A sandbox made straight in the double, which no workspace entry points to, stamped with `installationId` if given. */
    unrecordedBox: async (installationId?: string) => {
      const id = crypto.randomUUID();

      const response = await box(id, '', { method: 'PUT', body: JSON.stringify({ installationId }) });

      assert.equal(response.status, 200);

      return id;
    },
    requests: (method: string, pattern: RegExp) => log.filter((r) => r.method === method && pattern.test(r.path)),
    createResponse: (operationId = crypto.randomUUID(), environment?: string) =>
      api('/v1/sessions', { operationId, template: 'base', model, ...(environment && { environment }) }),
    create: async (environment?: string) => {
      const response = await rig.createResponse(undefined, environment);
      assert.equal(response.status, 201, await response.clone().text());

      return CreateSessionResponse.parse(await response.json()).session;
    },
    send: (
      id: string,
      text: string,
      operationId: string = crypto.randomUUID(),
      calls: Call | readonly Call[] = [],
      conversationId?: string,
    ) => {
      next = [calls].flat();

      return api(conversation(id, conversationId) + '/messages', { operationId, text });
    },
    bash: (command: string): Call => ({ id: crypto.randomUUID(), name: 'bash', arguments: { command } }),
    accepted: async (response: Response) => {
      assert.equal(response.status, 202, await response.clone().text());

      return OperationReceipt.parse(await response.json());
    },
    settled: (id: string) => waitFor(() => session(id), runEnded),
    snapshot: async (id: string, conversationId?: string) =>
      Snapshot.parse(await (await api(conversation(id, conversationId) + '/snapshot')).json()),
    history: async (id: string, conversationId?: string) =>
      HistoryResponse.parse(await (await api(conversation(id, conversationId) + '/history?limit=100')).json()),
    /** Goes back in a conversation (the first unless another is named): `before` and every entry after it are cut. */
    rewindResponse: (id: string, before: string, operationId: string = crypto.randomUUID(), conversationId?: string) =>
      api(conversation(id, conversationId) + '/rewind', { operationId, before }),
    rewind: async (id: string, before: string, operationId?: string, conversationId?: string) => {
      const response = await rig.rewindResponse(id, before, operationId, conversationId);
      assert.equal(response.status, 200, await response.clone().text());

      return RewindReceipt.parse(await response.json());
    },
    /** The server's base URL, which changes on restart. */
    base: () => server.url('/'),
    services: server.services,
    /** A session's rows in the main database, for a test that reads or writes them past the server. */
    store: (sessionId: string) => new SessionStore(server.services().db, sessionId),
    /** What the passing of time does to a sandbox: it is idle past the delete limit, and the hourly sweep runs. */
    expire: async (workspaceId: string) => {
      const services = server.services();
      changeWorkspace(services.db, workspaceId, (entry) => ({ ...entry, lastActiveAt: new Date(0).toISOString() }));
      await services.sweep();
    },
    /** Where the server keeps its databases and attachments. */
    dataDir: server.dataDir,
    /** `changed` settings apply from the start; an undefined one goes back to its production default. */
    restart: async (whileStopped?: () => Promise<void>, changed: Record<string, string | undefined> = {}) => {
      current = Object.fromEntries(
        Object.entries({ ...current, ...changed }).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value]],
        ),
      );

      await server.restart(current, whileStopped);
    },
    /** Also deletes every sandbox the rig made, which kills what still runs there: all tests share one container. */
    close: async () => {
      await server.close();
      const made = new Set(rig.requests('PUT', /^\/workspaces\/[^/]+$/).map(({ path }) => path.split('/')[2] ?? ''));

      await Promise.all([...made].map((id) => box(id, '', { method: 'DELETE' }).catch(() => undefined)));
    },
  };

  return rig;
}

/** A rig with one session whose model runs each sent command once. */
export async function commandSession(intercept: Intercept = () => undefined, settings: Record<string, string> = {}) {
  const rig = await lifecycleRig(settings);
  rig.setIntercept(intercept);
  const { id } = await rig.create();

  const post = (suffix: string, body: Record<string, string>) =>
    rig.api(`/v1/sessions/${id}/conversations/1${suffix}`, body);

  return {
    send: async (command?: string) =>
      rig.accepted(await rig.send(id, 'Run it', undefined, command ? rig.bash(command) : undefined)),
    // A killed supervisor is reported only after its heartbeat goes quiet.
    settled: () => waitFor(() => rig.session(id), runEnded, 40_000),
    post,
    run: async () => (await rig.session(id)).run,
    // The session's row in the list.
    listedRun: async () => ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions[0]?.run,
    lastResult: () => toolResults(rig.bodies.at(-1) ?? '').at(-1),
    close: rig.close,
  };
}
