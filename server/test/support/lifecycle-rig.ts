import assert from 'node:assert/strict';

import {
  CancelRunResponse,
  type CreateSessionRequest,
  CreateSessionResponse,
  HistoryResponse,
  ListSessionsResponse,
  OperationReceipt,
  RewindReceipt,
  Session,
  type Snapshot,
} from '@cloud-swe/protocol';

import { SessionStore } from '../../src/harness/session-store.ts';
import { DockerCreate, DockerWorkspaceInfo } from '../../src/sandboxes/docker.ts';
import { changeWorkspace } from '../../src/sandboxes/store.ts';
import { conversationTopic, followConversation, liveSocket, readSnapshot } from './live-client.ts';
import { modelAnswer, titleAnswer, titledMessage } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { providerOf } from './providers.ts';
import {
  type Call,
  call,
  callApi,
  headers,
  type Json,
  model,
  refusal,
  runEnded,
  sandboxSettled,
  waitFor,
} from './rig.ts';
import { commandIdentity, commandProgress, sandboxFetch, sandboxLedger } from './sandbox-reader.ts';
import { DOCKER, realFetch, type Settings, testServer } from './server.ts';

// `host` and `authorization` let a test answer a fake upstream, such as a network-secret provider.
export type SandboxRequest = {
  method: string;
  path: string;
  search: string;
  body: string;
  /** The body when it isn't text, such as a file's. */
  bytes: Uint8Array<ArrayBuffer>;
  host: string;
  authorization: string | null;
  headers: Headers;
  /** The server gave up on it. */
  signal: AbortSignal;
};

/** Returning a response replaces the sandbox's own answer; `forward` sends the request on first. */
export type Intercept = (
  request: SandboxRequest,
  forward: () => Promise<Response>,
) => Response | undefined | Promise<Response | undefined>;

/** Answers a model request, given its body. The request itself has been read. */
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
  const sandboxes = sandboxLedger();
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

    if (providerOf(request)) return answerModel(request);
    const bytes = new Uint8Array(await request.arrayBuffer());
    const body = new TextDecoder().decode(bytes);

    const entry = {
      method: request.method,
      path: url.pathname,
      search: url.search,
      body,
      bytes,
      host: url.hostname,
      authorization: request.headers.get('authorization'),
      headers: request.headers,
      signal: request.signal,
    };

    log.push(entry);
    sandboxes.note(request.method, request.url);

    const forward = () =>
      realFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: body ? bytes : undefined,
        signal: request.signal,
      });

    const intercepted = await intercept(entry, forward);

    if (intercepted) return intercepted;

    if (url.hostname === 'api.github.com') return Response.json([]);

    return url.origin === new URL(DOCKER.DOCKER_SANDBOX_URL).origin ? forward() : undefined;
  };

  let current: Settings = {
    ...DOCKER,
    ANTHROPIC_API_KEY: 'fake-key',
    ...settings,
  };

  const server = await testServer(current, outbound);

  const api = (path: string, body?: Json, method = 'POST') =>
    callApi(server.url('/'), path, body ? method : 'GET', body);

  // Straight to the double, past the interceptor.
  const sandbox = (id: string, action: string, body?: string, method = body === undefined ? 'GET' : 'POST') =>
    sandboxFetch(id, action, { method, body });

  const session = async (id: string) => Session.parse(await (await api(`/v1/sessions/${id}`)).json());

  /** The session a request changed. */
  const changed = async (response: Response) => {
    assert.equal(response.status, 200, await response.clone().text());

    return Session.parse(await response.json());
  };

  /** The conversation a session began with. */
  const firstConversation = (id: string) =>
    String(
      server
        .services()
        .db.sql.query<{ id: number | null }, [string]>('SELECT min(id) AS id FROM conversations WHERE session_id = ?')
        .get(id)?.id ?? 1,
    );

  // A conversation's routes; the session's first conversation unless another is named.
  const conversation = (id: string, conversationId = firstConversation(id)) =>
    `/v1/sessions/${id}/conversations/${conversationId}`;

  const rig = {
    bodies,
    titleBodies,
    log,
    api,
    session,
    /** A page of the session list. */
    list: async (query = '') => ListSessionsResponse.parse(await (await api('/v1/sessions' + query)).json()),
    /** The session's row in the list. */
    row: async (id: string) => (await rig.list()).sessions.find((summary) => summary.id === id),
    update: async (id: string, change: Json) => changed(await api(`/v1/sessions/${id}`, change, 'PATCH')),
    /** Settles the session, or unsettles it. */
    putAway: async (id: string, action: 'settle' | 'unsettle' = 'settle') =>
      changed(await api(`/v1/sessions/${id}/${action}`, {})),
    putAwayRefusal: async (id: string) => refusal(await api(`/v1/sessions/${id}/settle`, {})),
    /** Deletes the session, as a person does. Its sandboxes go in the sweep that follows. */
    remove: async (id: string) => assert.equal((await api(`/v1/sessions/${id}`, {}, 'DELETE')).status, 204),
    removeRefusal: async (id: string) => refusal(await api(`/v1/sessions/${id}`, {}, 'DELETE')),
    sandbox,
    firstConversation,
    conversation,
    /** Follows a conversation; the session's first unless another is named. A client that comes back passes what it held. */
    events: (id: string, conversationId = firstConversation(id), held?: Snapshot) =>
      followConversation(server.url('/'), headers, conversationTopic(id, conversationId, held), held),
    /** A client's connection that follows nothing yet. */
    live: () => liveSocket(server.url('/'), headers),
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
    installationId: () => DockerCreate.parse(JSON.parse(rig.creates()[0]?.body ?? '')).installationId,
    /** A sandbox made straight in the double, which no workspace entry points to, stamped with `installationId` if given. */
    unrecordedBox: async (installationId?: string) => {
      const id = crypto.randomUUID();
      const response = await sandbox(id, '', JSON.stringify({ installationId }), 'PUT');
      assert.equal(response.status, 200);
      sandboxes.add(id);

      return id;
    },
    requests: (method: string, pattern: RegExp) => log.filter((r) => r.method === method && pattern.test(r.path)),
    /** The sandboxes the server asked the provider for. */
    creates: () => rig.requests('PUT', /^\/workspaces\/[^/]+$/),
    /** The commands the server sent to a sandbox. */
    dispatches: () => rig.requests('POST', /\/commands$/),
    /** The tool results in the newest request to the model. */
    results: () => toolResults(bodies.at(-1) ?? ''),
    lastResult: () => rig.results().at(-1),
    lastOutput: () => rig.lastResult()?.output ?? '',
    createResponse: (operationId = crypto.randomUUID(), environment?: string, repo?: CreateSessionRequest['repo']) =>
      api('/v1/sessions', {
        operationId,
        model,
        ...(environment && { environment }),
        ...(repo && { repo }),
      }),
    /** A new chat, as the app gets it: its sandbox is still being made. */
    begin: async (environment?: string, repo?: CreateSessionRequest['repo']) => {
      const response = await rig.createResponse(undefined, environment, repo);
      assert.equal(response.status, 201, await response.clone().text());

      return CreateSessionResponse.parse(await response.json()).session;
    },
    /** A new chat whose sandbox is ready. */
    create: async (environment?: string, repo?: CreateSessionRequest['repo']) => {
      const { id } = await rig.begin(environment, repo);

      return waitFor(() => session(id), sandboxSettled);
    },
    send: (
      id: string,
      text: string,
      operationId: string = crypto.randomUUID(),
      calls: Call | readonly Call[] = [],
      conversationId?: string,
    ) => {
      next = [calls].flat();

      return rig.submit(id, { operationId, text }, conversationId);
    },
    /** Sends a message with the fields a client may add to its text. */
    submit: (
      id: string,
      message: { text: string; operationId?: string; mode?: string; attachments?: string[] },
      conversationId?: string,
    ) => api(conversation(id, conversationId) + '/messages', { operationId: crypto.randomUUID(), ...message }),
    /** Sends a message, and waits until the run it started has completed. */
    run: async (id: string, text: string, calls?: Call | readonly Call[], conversationId?: string) => {
      const receipt = await rig.accepted(await rig.send(id, text, undefined, calls, conversationId));
      const ended = await rig.settled(id);
      assert.equal(ended.run.kind, 'completed', JSON.stringify(ended.run));

      return { ...ended, receipt };
    },
    cancel: (id: string, runId: string, operationId: string = crypto.randomUUID(), conversationId?: string) =>
      api(conversation(id, conversationId) + '/cancel', { operationId, runId }),
    cancelled: async (response: Response) => {
      assert.equal(response.status, 202, await response.clone().text());

      return CancelRunResponse.parse(await response.json());
    },
    bash: (command: string) => call('bash', { command }),
    accepted: async (response: Response) => {
      assert.equal(response.status, 202, await response.clone().text());

      return OperationReceipt.parse(await response.json());
    },
    settled: (id: string) => waitFor(() => session(id), runEnded),
    snapshot: (id: string, conversationId = firstConversation(id)) =>
      readSnapshot(server.url('/'), headers, conversationTopic(id, conversationId)),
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
    async [Symbol.asyncDispose]() {
      await server[Symbol.asyncDispose]();
      await sandboxes[Symbol.asyncDispose]();
    },
  };

  return rig;
}

export type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

/**
 * Holds the first sandbox request `match` accepts until `release()`. Held as a `request`, it has not reached the
 * provider yet. Held as an `answer`, the provider has acted and the server has not heard.
 */
export function hold(part: 'request' | 'answer', match: (request: SandboxRequest) => boolean) {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  let held: SandboxRequest | undefined;

  const intercept: Intercept = async (request, forward) => {
    if (held || !match(request)) return undefined;
    held = request;
    const early = part === 'answer' ? await forward() : undefined;
    await gate;

    return early ?? forward();
  };

  return { intercept, release, held: () => waitFor(() => held) };
}

/** Waits until the first command the server sent has printed `started`, and returns which command that is. */
export async function commandStarted(rig: Rig) {
  const identity = commandIdentity((await waitFor(() => rig.dispatches()[0])).body);
  await waitFor(
    () => commandProgress(identity),
    (progress) => progress?.output.includes('started') === true,
  );

  return identity;
}

/** Waits until the server has marked the session as one a restart need not open. */
export const atRest = (rig: Rig, id: string) =>
  waitFor(
    () => rig.services().db.sql.query<{ awake: number }, [string]>('SELECT awake FROM sessions WHERE id = ?').get(id),
    (row) => row?.awake === 0,
  );

/** A rig with one session whose model runs each sent command once. */
export async function commandSession(intercept: Intercept = () => undefined, settings: Record<string, string> = {}) {
  const rig = await lifecycleRig(settings);
  rig.setIntercept(intercept);
  const { id } = await rig.create();

  return {
    send: async (command?: string) =>
      rig.accepted(await rig.send(id, 'Run it', undefined, command ? rig.bash(command) : undefined)),
    // A killed supervisor is reported only after its heartbeat goes quiet.
    settled: () => waitFor(() => rig.session(id), runEnded, 40_000),
    cancel: (runId: string) => rig.cancel(id, runId),
    run: async () => (await rig.session(id)).run,
    // The session's row in the list.
    listedRun: async () => (await rig.list()).sessions[0]?.run,
    lastResult: rig.lastResult,
    lastOutput: rig.lastOutput,
    sandbox: rig.sandbox,
    restart: rig.restart,
    [Symbol.asyncDispose]: rig[Symbol.asyncDispose],
  };
}
