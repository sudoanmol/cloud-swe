import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';

import { SessionStore } from '../../src/harness/session-store.ts';
import { FakeGitHub } from './github-fake.ts';
import type { Answer } from './lifecycle-rig.ts';
import { conversationTopic, readSnapshot } from './live-client.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, call, callApi, headers, type Json, model, runEnded, sandboxSettled, waitFor } from './rig.ts';
import { sandboxInternet } from './sandbox-internet.ts';
import { sandboxLedger } from './sandbox-reader.ts';
import { DOCKER, realFetch, testServer } from './server.ts';

/**
 * One server with a GitHub, a scripted model and the real Docker sandbox. `calls` holds one tool round per model turn.
 * The GitHub is the fake, or the real one's App settings with `realFetch` as its handler. With the fake, a sandbox
 * command reaches only it and `elsewhere`, which answers for every other host. `answer` replaces the scripted model.
 */
export async function gitServer(
  fake: Pick<FakeGitHub, 'handle'> & { appSettings: Record<string, string>; answer?: Answer },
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

      if (fake.answer) return fake.answer(body, request);

      return modelAnswer(model.id, calls.shift() ?? []);
    }

    if (host === 'api.github.com' || host === 'github.com') return fake.handle(request);
    sandboxes.note(request.method, request.url);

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
    /** The conversation a session began with, as it is now. */
    snapshot: (id: string) => readSnapshot(server.url('/'), headers, conversationTopic(id, '1')),
    /** Runs one tool call as the scripted agent, and returns what the model was given back. */
    agent: async (sessionId: string, name: string, args: Call['arguments']) => {
      calls.push([call(name, args)]);
      await send(api, sessionId, 'Run ' + name);
      await settled(api, sessionId);

      return toolResults(bodies.at(-1) ?? '').at(-1);
    },
    dataDir: server.dataDir,
    /** A session's rows in the main database. */
    store: (sessionId: string) => new SessionStore(server.services().db, sessionId),
    /** Stops the server and deletes its data, every Docker sandbox it made and the fake GitHub's repositories. */
    async [Symbol.asyncDispose]() {
      await server[Symbol.asyncDispose]();
      await sandboxes[Symbol.asyncDispose]();
      internet?.close();

      if (fake instanceof FakeGitHub) await rm(fake.root, { recursive: true, force: true });
    },
  };
}

type Api = Awaited<ReturnType<typeof gitServer>>['api'];

/** A new session whose sandbox is ready. */
export async function createSession(api: Api, repo?: string, environment?: string) {
  const request = {
    operationId: crypto.randomUUID(),
    model,
    ...(environment && { environment }),
  };

  const created = await api('/v1/sessions', 'POST', repo ? { ...request, repo: { url: repo } } : request);

  if (created.status !== 201) throw new Error('Create failed: ' + (await created.text()));

  const { id } = CreateSessionResponse.parse(await created.json()).session;

  return waitFor(() => getSession(api, id), sandboxSettled);
}

export async function getSession(api: Api, id: string) {
  return Session.parse(await (await api('/v1/sessions/' + id)).json());
}

export async function send(api: Api, sessionId: string, text: string) {
  const { activeConversationId } = await getSession(api, sessionId);

  const sent = await api(`/v1/sessions/${sessionId}/conversations/${activeConversationId}/messages`, 'POST', {
    operationId: crypto.randomUUID(),
    text,
  });

  if (sent.status !== 202) throw new Error('Send failed: ' + (await sent.text()));
}

export function settled(api: Api, sessionId: string, timeoutMs?: number) {
  return waitFor(() => getSession(api, sessionId), runEnded, timeoutMs);
}

/** Puts `access`'s key in the session's environment as a person does: the agent asks for its hosts, they enter the key. */
export async function allowSecret(
  api: Api,
  calls: Call[][],
  sessionId: string,
  { value, ...access }: { name: string; value: string; hosts: string[]; header?: string; format?: string },
) {
  calls.push([call('request_network_secret', { ...access, reason: 'The test calls it' })], []);
  await send(api, sessionId, `Ask for ${access.name}`);
  const { run, secretRequests } = await settled(api, sessionId);
  const request = secretRequests.find(({ name, state }) => name === access.name && state === 'pending');
  assert.ok(request, `${access.name} was asked for`);
  const answer = await api(`/v1/sessions/${sessionId}/secret-requests/${request.id}`, 'POST', { value });
  assert.equal(answer.status, 200, await answer.text());
  // The outcome starts a run of its own, which must not take the next scripted call.
  await waitFor(
    () => getSession(api, sessionId),
    (session) => runEnded(session) && JSON.stringify(session.run) !== JSON.stringify(run),
  );
}
