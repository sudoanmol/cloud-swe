/**
 * Path: server/test/git-env.ts
 * Used by: server/test/{e2b-live.test,github-access.test,github-live.test,initial-repo.test,network-secrets.test,sandbox-reads.test}.ts.
 * Purpose: A server wired to the fake GitHub (or the real one), plus session helpers for the Git tests.
 */

import { rm } from 'node:fs/promises';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';

import { SessionStore } from '../src/session-store.ts';
import { FakeGitHub } from './github-fake.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { type Call, callApi, type Json, model, runEnded, waitFor } from './rig.ts';
import { sandboxInternet } from './sandbox-internet.ts';
import { sandboxLedger } from './sandbox-reader.ts';
import { DOCKER, realFetch, testServer } from './server.ts';

/**
 * One server with a GitHub, a scripted model and the real Docker sandbox. `calls` holds one tool round per model turn.
 * The GitHub is the fake, or the real one's App settings with `realFetch` as its handler. With the fake, a sandbox
 * command reaches only it and `elsewhere`, which answers for every other host.
 */
export async function gitServer(
  fake: Pick<FakeGitHub, 'handle'> & { appSettings: Record<string, string> },
  calls: Call[][] = [],
  bodies: string[] = [],
  settings: Record<string, string> = {},
  elsewhere?: (request: Request) => Response,
) {
  const sandboxes = sandboxLedger();

  const internet =
    fake instanceof FakeGitHub
      ? await sandboxInternet((request) =>
          elsewhere && !/(^|\.)github\.com$/.test(new URL(request.url).hostname)
            ? elsewhere(request)
            : fake.handle(request),
        )
      : undefined;

  const outbound = async (request: Request) => {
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

    return realFetch(internet ? internet.connected(request) : request);
  };

  const server = await testServer(
    { ...DOCKER, ANTHROPIC_API_KEY: 'fake-key', ...fake.appSettings, ...settings },
    outbound,
  );

  // As GitHub sign-in stores it, for the App's installation and the commit credit.
  server.services().credentials.setGitHubIdentity({
    login: 'octo',
    name: 'Octo Cat',
    email: '42+octo@users.noreply.github.com',
  });

  const api = (path: string, method?: string, body?: Json) => callApi(server.url('/'), path, method, body);

  return {
    api,
    dataDir: server.dataDir,
    /** A session's rows in the main database. */
    store: (sessionId: string) => new SessionStore(server.services().db, sessionId),
    /** Stops the server and deletes its data, every Docker sandbox it made and the fake GitHub's repositories. */
    close: async () => {
      await server.close();
      await sandboxes.deleteAll();
      internet?.close();

      if (fake instanceof FakeGitHub) await rm(fake.root, { recursive: true, force: true });
    },
  };
}

type Api = Awaited<ReturnType<typeof gitServer>>['api'];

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

export function settled(api: Api, sessionId: string, timeoutMs?: number) {
  return waitFor(() => getSession(api, sessionId), runEnded, timeoutMs);
}
