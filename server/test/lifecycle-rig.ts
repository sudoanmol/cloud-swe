/**
 * Path: server/test/lifecycle-rig.ts
 * Used by: server/test/{anthropic-live.test,archive.test,attachments.test,background-recovery.test,background.test,codemode.test,command-outage.test,command-recovery.test,compaction.test,controls.test,credentials.test,delta-stream.test,environment-delivery.test,event-frames.test,git-env,github-access.test,github-live.test,held-rig,interaction.test,lifecycle.test,long-response.test,messages.test,model-choice.test,model-errors.test,native-content.test,queue-full.test,rewind.test,sandbox-cap.test,sandbox-sweep.test,sandbox-wake.test,secret-requests.test,sent-marks.test,session-delete.test,session-list.test,session-search.test,session-title.test,sse-disconnect.test,tool-events.test,tool-images.test,tools.test,transcript.test,two-clients.test,web.test}.ts.
 * Purpose: A Worker with an interceptable sandbox and model, for lifecycle tests.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CreateSessionResponse,
  HistoryResponse,
  ListSessionsResponse,
  OperationReceipt,
  RewindReceipt,
  Session,
  Snapshot,
} from '@cloud-swe/protocol';
import type { AnswerQuestionRequest } from '@cloud-swe/protocol/interaction';
import { type Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import { DockerCreate, DockerWorkspaceInfo } from '../src/workspaces/docker.ts';
import { sessionEvents } from './event-stream.ts';
import { modelAnswer, titleAnswer, titledMessage } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, headers, model, runEnded, waitFor } from './rig.ts';
import { runtime, type RuntimeOptions } from './runtime.ts';

// `host` and `authorization` let a test answer a fake upstream, such as a network-secret provider.
export type SandboxRequest = {
  method: string;
  path: string;
  search: string;
  body: string;
  host: string;
  authorization: string | null;
};

const NextAlarm = z.object({ alarm: z.number().nullable() });

/** Returning a response replaces the sandbox's own answer; `forward` sends the request on first. */
export type Intercept = (
  request: SandboxRequest,
  forward: () => Promise<globalThis.Response>,
) => globalThis.Response | undefined | Promise<globalThis.Response | undefined>;

/** Answers a model request, given its body. */
export type Answer = (body: string, request: WorkerRequest) => WorkerResponse | Promise<WorkerResponse>;

/**
 * A Worker under test with a scripted model and the Docker sandbox double behind an interceptor.
 * Lifecycle settings go in `settings`; `restart()` reopens the same persisted storage.
 */
export async function lifecycleRig(settings: Record<string, string> = {}) {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-lifecycle-'));
  const bodies: string[] = [];
  // Title requests, kept apart so `bodies` holds only the agent's.
  const titleBodies: string[] = [];
  let titleAnswerOf: Answer | undefined;
  const log: SandboxRequest[] = [];
  let next: Call | undefined;
  let answer: Answer | undefined;
  let intercept: Intercept = () => undefined;

  const dev = {
    outboundService: {
      type: 'fetcher',
      handler: async (request) => {
        if (new URL(request.url).hostname === 'api.anthropic.com') {
          const body = await request.text();
          const titled = titledMessage(body);

          if (titled !== undefined) {
            titleBodies.push(body);

            return titleAnswerOf ? titleAnswerOf(body, request) : titleAnswer(titled);
          }

          bodies.push(body);

          if (answer) return answer(body, request);
          const call = next;
          next = undefined;

          return modelAnswer(model.id, call ? [call] : []);
        }

        const body = request.method === 'GET' ? '' : await request.text();
        const url = new URL(request.url);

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
          fetch(request.url, { method: request.method, headers: [...request.headers], body: body || undefined });

        const response = (await intercept(entry, forward)) ?? (await forward());

        return new WorkerResponse(await response.arrayBuffer(), { status: response.status });
      },
    },
  } satisfies NonNullable<RuntimeOptions['dev']>;

  const bindings = new Map(
    Object.entries({ WORKSPACE_BACKEND: 'docker', MODEL_ID: model.id, ANTHROPIC_API_KEY: 'fake-key', ...settings }),
  );

  let mf = runtime(storage, { bindings: Object.fromEntries(bindings), dev });
  let base = await mf.ready;

  const api = (
    path: string,
    body?: Record<string, string | string[] | true> | AnswerQuestionRequest,
    method = 'POST',
  ) =>
    fetch(new URL(path, base), {
      method: body ? method : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

  const sandbox = (id: string, action: string, body?: string) =>
    fetch(new URL(`/workspaces/${id}${action}`, process.env.DOCKER_SANDBOX_URL), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN, 'Content-Type': 'application/json' },
      body,
    });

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
      sessionEvents(new URL(conversation(id, conversationId) + '/events', base), headers),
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
    /** The Catalog's own ID, as its first sandbox create sent it to the double. */
    catalogId: () =>
      DockerCreate.parse(JSON.parse(rig.requests('PUT', /^\/workspaces\/[^/]+$/)[0]?.body ?? '')).catalogId,
    /** A sandbox made straight in the double, which no workspace entry points to, stamped with `catalogId` if given. */
    unrecordedBox: async (catalogId?: string) => {
      const id = crypto.randomUUID();

      const response = await fetch(new URL(`/workspaces/${id}`, process.env.DOCKER_SANDBOX_URL), {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ catalogId }),
      });

      assert.equal(response.status, 200);

      return id;
    },
    requests: (method: string, pattern: RegExp) => log.filter((r) => r.method === method && pattern.test(r.path)),
    createResponse: (operationId = crypto.randomUUID(), environment?: string) =>
      fetch(new URL('/v1/sessions', base), {
        method: 'POST',
        headers,
        body: JSON.stringify({ operationId, template: 'base', model, environment }),
      }),
    create: async (environment?: string) => {
      const response = await rig.createResponse(undefined, environment);
      assert.equal(response.status, 201, await response.clone().text());

      return CreateSessionResponse.parse(await response.json()).session;
    },
    send: (
      id: string,
      text: string,
      operationId: string = crypto.randomUUID(),
      call?: Call,
      conversationId?: string,
    ) => {
      next = call;

      return api(conversation(id, conversationId) + '/messages', { operationId, text });
    },
    bash: (command: string): Call => ({ id: crypto.randomUUID(), name: 'bash', arguments: { command } }),
    accepted: async (response: globalThis.Response) => {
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
    /** The Worker's base URL, which changes on restart. */
    base: () => base,
    /** The R2 bucket that holds image attachments. */
    attachments: () => mf.getR2Bucket('ATTACHMENTS'),
    /** Makes every R2 delete, and the Catalog's lists of what to delete, fail until set back to 'ok'. A restart clears it. */
    r2Deletes: async (state: 'fail' | 'ok') => {
      const response = await fetch(new URL('/test/r2-deletes', base), { method: 'POST', body: state });
      assert.equal(response.status, 204);
    },
    /** When the session's Thread wakes next, or null. While a job's tick runs, that is agents' 30 s deadman alarm. */
    nextAlarm: async (id: string) => NextAlarm.parse(await (await api(`/test/sessions/${id}/alarm`)).json()).alarm,
    /** What the passing of time does to a sandbox: it is idle past the delete limit, and the Catalog's sweep wakes. */
    expire: async (workspaceId: string) => {
      assert.equal((await api(`/test/workspaces/${workspaceId}/expire`, {})).status, 204);
    },
    /** The Worker's persistence directory. */
    storage,
    /**
     * `whileStopped` runs between stop and start, when the Worker's SQLite files can be written from outside. `changed`
     * settings apply from the start; an undefined one goes back to its production default.
     */
    restart: async (whileStopped?: () => Promise<void>, changed: Record<string, string | undefined> = {}) => {
      await mf.dispose();
      await whileStopped?.();

      for (const [name, value] of Object.entries(changed)) {
        if (value === undefined) bindings.delete(name);
        else bindings.set(name, value);
      }

      mf = runtime(storage, { bindings: Object.fromEntries(bindings), dev });
      base = await mf.ready;
    },
    /** Also deletes every sandbox the rig made, which kills what still runs there: all tests share one container. */
    close: async () => {
      await mf.dispose();
      const made = new Set(rig.requests('PUT', /^\/workspaces\/[^/]+$/).map(({ path }) => path));

      await Promise.all(
        [...made].map((path) =>
          fetch(new URL(path, process.env.DOCKER_SANDBOX_URL), {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN },
          }).catch(() => undefined),
        ),
      );

      await rm(storage, { recursive: true, force: true });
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
    // The session's row in the list, which the Catalog holds.
    listedRun: async () => ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions[0]?.run,
    lastResult: () => toolResults(rig.bodies.at(-1) ?? '').at(-1),
    close: rig.close,
  };
}
