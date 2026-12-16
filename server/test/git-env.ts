/**
 * Path: server/test/git-env.ts
 * Used by: server/test/{egress.test,git-clone-access.test,git-proxy.test,github-live.test,initial-repo.test,sandbox-reads.test,two-clients.test}.ts.
 * Purpose: A Worker wired to the fake GitHub (or the real one), plus session and sandbox token helpers for the Git tests.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';
import type { Request as WorkerRequest } from 'miniflare';

import { FakeGitHub } from './github-fake.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { type Call, callApi, type Json, model, runEnded, sandboxFile, sandboxLedger, waitFor } from './rig.ts';
import { forwardOutbound, runtime } from './runtime.ts';

/**
 * One Worker with a GitHub, a scripted model and the real Docker sandbox. `calls` holds one tool round per model turn.
 * The GitHub is the fake, or the real one's App settings with `forwardOutbound` as its handler.
 */
export async function gitWorker(
  fake: Pick<FakeGitHub, 'appSettings' | 'handle'>,
  port: number,
  calls: Call[][] = [],
  bodies: string[] = [],
  settings: Record<string, string> = {},
) {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-git-'));
  const sandboxes = sandboxLedger();

  const start = () =>
    runtime(storage, {
      bindings: {
        MODEL_ID: model.id,
        ANTHROPIC_API_KEY: 'fake-key',
        PUBLIC_URL: `http://${hostname()}:${port}`,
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

            return forwardOutbound(request);
          },
        },
      },
      listen: { host: '0.0.0.0', port },
    });

  let mf = start();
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
      await rm(storage, { recursive: true, force: true });

      if (fake instanceof FakeGitHub) await rm(fake.root, { recursive: true, force: true });
    },
    /** Stops the Worker, runs `whileDown` against its stored files, and starts it again on the same port. */
    restart: async (whileDown: () => Promise<void>) => {
      await mf.dispose();
      await whileDown();

      // The old process can hold the fixed port for a moment, and the new one then exits on start.
      for (let attempt = 0; ; attempt++) {
        mf = start();

        try {
          await mf.ready;

          return;
        } catch (error) {
          await mf.dispose().catch(() => undefined);

          if (attempt === 20) throw error;
          await setTimeout(250);
        }
      }
    },
  };
}

type Api = Awaited<ReturnType<typeof gitWorker>>['api'];

export async function createSession(api: Api, repo?: string, template = 'base') {
  const request = {
    operationId: crypto.randomUUID(),
    template,
    model,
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

/** The capability token the sandbox's Git config sends to the proxy. */
export async function gitToken(workspaceId: string): Promise<string> {
  return /Bearer ([0-9a-f]{64})/.exec((await sandboxFile(workspaceId, '.cloud-swe/git.config')) ?? '')?.[1] ?? '';
}
