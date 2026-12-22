/**
 * Path: server/test/git-env.ts
 * Used by: server/test/{e2b-live.test,github-access.test,github-live.test,initial-repo.test,network-secrets.test,sandbox-reads.test}.ts.
 * Purpose: A Worker wired to the fake GitHub (or the real one), plus session helpers for the Git tests.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';
import type { Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';

import { FakeGitHub } from './github-fake.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { type Call, callApi, type Json, model, runEnded, sandboxLedger, waitFor } from './rig.ts';
import { forwardOutbound, runtime } from './runtime.ts';
import { sandboxInternet } from './sandbox-internet.ts';

/**
 * One Worker with a GitHub, a scripted model and the real Docker sandbox. `calls` holds one tool round per model turn.
 * The GitHub is the fake, or the real one's App settings with `forwardOutbound` as its handler. With the fake, a sandbox
 * command reaches only it and `elsewhere`, which answers for every other host.
 */
export async function gitWorker(
  fake: Pick<FakeGitHub, 'handle'> & { appSettings: Record<string, string> },
  calls: Call[][] = [],
  bodies: string[] = [],
  settings: Record<string, string> = {},
  elsewhere?: (request: WorkerRequest) => WorkerResponse,
) {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-git-'));
  const sandboxes = sandboxLedger();

  const internet =
    fake instanceof FakeGitHub
      ? await sandboxInternet((request) =>
          elsewhere && !/(^|\.)github\.com$/.test(new URL(request.url).hostname)
            ? elsewhere(request)
            : fake.handle(request),
        )
      : undefined;

  const mf = runtime(storage, {
    bindings: {
      MODEL_ID: model.id,
      ANTHROPIC_API_KEY: 'fake-key',
      ...fake.appSettings,
      ...settings,
    },
    dev: {
      outboundService: {
        type: 'fetcher',
        handler: async (request: WorkerRequest) => {
          const host = new URL(request.url).hostname;

          if (host === 'api.anthropic.com') {
            const body = await request.text();
            const titled = answerTitle(body);

            if (titled) return titled;
            bodies.push(body);

            return modelAnswer(model.id, calls.shift() ?? []);
          }

          if (host === 'api.github.com' || host === 'github.com') return fake.handle(request);
          sandboxes.note(request.method, request.url, request.headers.get('authorization'));

          return forwardOutbound(internet ? internet.connected(request) : request);
        },
      },
    },
  });

  const base = await mf.ready;

  const api = (path: string, method?: string, body?: Json) => callApi(base, path, method, body);

  return {
    base,
    api,
    storage,
    /** Stops the Worker and deletes its storage, every Docker sandbox it made and the fake GitHub's repositories. */
    close: async () => {
      await mf.dispose();
      await sandboxes.deleteAll();
      internet?.close();
      await rm(storage, { recursive: true, force: true });

      if (fake instanceof FakeGitHub) await rm(fake.root, { recursive: true, force: true });
    },
  };
}

type Api = Awaited<ReturnType<typeof gitWorker>>['api'];

export async function createSession(api: Api, repo?: string, template = 'base', environment?: string) {
  const request = {
    operationId: crypto.randomUUID(),
    template,
    model,
    ...(environment && { environment }),
  };

  const created = await api('/v1/sessions', 'POST', repo ? { ...request, repo: { url: repo } } : request);

  if (created.status !== 201) throw new Error('Create failed: ' + (await created.text()));

  return CreateSessionResponse.parse(await created.json()).session;
}

export async function getSession(api: Api, id: string) {
  return Session.parse(await (await api('/v1/sessions/' + id)).json());
}

export async function send(api: Api, sessionId: string, text: string) {
  const sent = await api(`/v1/sessions/${sessionId}/conversations/1/messages`, 'POST', {
    operationId: crypto.randomUUID(),
    text,
  });

  if (sent.status !== 202) throw new Error('Send failed: ' + (await sent.text()));
}

export function settled(api: Api, sessionId: string) {
  return waitFor(() => getSession(api, sessionId), runEnded);
}
