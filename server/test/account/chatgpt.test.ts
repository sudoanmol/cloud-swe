// The sign-in with ChatGPT, against a double of OpenAI's sign-in. All of it is in this file: pi-ai listens on one fixed
// port while a sign-in goes on, and the tests of a file run one after the other.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ListModelsResponse } from '@cloud-swe/protocol';
import { ModelCredentialStatus, StartChatGptSignInResponse } from '@cloud-swe/protocol/credentials';

import { failureFromDetail } from '../../src/harness/failures.ts';
import { classifyProviderError, sessionModels } from '../../src/sessions/pi-models.ts';
import { noImages } from '../support/fakes.ts';
import { TOKENS } from '../support/prompt-cache.ts';
import { answering } from '../support/providers.ts';
import { callApi, type Json, printed, refusal, storedText } from '../support/rig.ts';
import { testServer } from '../support/server.ts';

const STATUS = '/v1/credentials/models/chatgpt';
const SIGN_IN = `${STATUS}/sign-in`;
// Whatever OpenAI says of a failure stays out of answers and logs.
const DETAIL = 'openai-detail-never-shown';

/** A server, and the double: `sent` holds the forms it got, `fails` is the status that it refuses the next one with. */
async function signInRig() {
  const sent: Record<string, string>[] = [];
  const world = answering(() => ({ text: 'Hello' }));
  // `held` keeps its next answer back, and `asked` says that it was asked for it.
  const openAi: { fails?: number | undefined; held?: Promise<void> | undefined; asked?: () => void } = {};
  let issued = 0;

  const server = await testServer({}, async (request) => {
    const { hostname, pathname } = new URL(request.url);

    if (pathname === '/v1/models') {
      assert.equal(request.headers.get('Authorization'), `Bearer secret-access-${issued}`);

      return Response.json({
        models: [
          { slug: 'gpt-6.2-sol', visibility: 'list' },
          { slug: 'made-next-year', visibility: 'list' },
          { slug: 'gpt-6-luna', visibility: 'hide' },
          { slug: 'gpt-6.3-astra', visibility: 'list' },
        ],
      });
    }

    if (hostname !== 'auth.openai.com') return world.outbound(request);
    if (pathname === '/.well-known/openid-configuration')
      return Response.json({ revocation_endpoint: 'https://auth.openai.com/revoke' });

    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    sent.push(form);
    const { fails } = openAi;
    openAi.fails = undefined;
    openAi.asked?.();
    await openAi.held;
    if (fails) return Response.json({ error: DETAIL }, { status: fails });
    if (pathname === '/revoke') return new Response();
    issued++;

    return Response.json({
      access_token: `secret-access-${issued}`,
      refresh_token: `secret-refresh-${issued}`,
      id_token: 'secret-id-token',
      expires_in: 3600,
      scope: 'openid chatgpt.tokens.use.direct',
    });
  });

  const api = (path: string, method = 'GET', body?: Json) => callApi(server.url('/'), path, method, body);

  const start = async () => {
    const response = await api(SIGN_IN, 'POST');
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get('Cache-Control'), 'no-store');

    return StartChatGptSignInResponse.parse(await response.json());
  };

  /** Where OpenAI sends the browser once the person has agreed, or with the answer given. */
  const returned = ({ url, redirectUrl }: Record<'url' | 'redirectUrl', string>, answer?: Record<string, string>) => {
    const state = new URL(url).searchParams.get('state') ?? '';

    return `${redirectUrl}?${new URLSearchParams({ state, ...(answer ?? { code: 'the-code', client_id: 'issued-client' }) })}`;
  };

  const finish = (url: string) => api(`${SIGN_IN}/finish`, 'POST', { url });
  const status = async () => ModelCredentialStatus.parse(await (await api(STATUS)).json());

  return {
    server,
    sent,
    openAi,
    asked: world.asked,
    api,
    start,
    returned,
    finish,
    status,
    credentials: () => server.services().credentials,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

const failed = { status: 502, code: 'chatgpt_sign_in_failed' };
const expired = { status: 400, code: 'invalid_sign_in_code' };

test('a client signs in to ChatGPT, and the tokens stay on the server, sealed, until it signs out', async () => {
  await using rig = await signInRig();
  assert.equal((await rig.status()).source, 'none');
  assert.equal((await fetch(rig.server.url(SIGN_IN), { method: 'POST' })).status, 401);
  assert.deepEqual(await refusal(await rig.api(STATUS, 'PUT', { key: 'a-key' })), {
    status: 400,
    code: 'unsupported_provider',
  });

  const begun = await rig.start();
  const page = new URL(begun.url);
  assert.equal(page.origin, 'https://auth.openai.com');
  assert.equal(page.searchParams.get('agent_name_hint'), 'Cloud SWE');
  assert.equal(page.searchParams.get('redirect_uri'), begun.redirectUrl);

  const said: string[] = [];
  const logs = await printed(async () => {
    const finished = await rig.finish(rig.returned(begun));
    assert.equal(finished.headers.get('Cache-Control'), 'no-store');
    said.push(await finished.text());
    said.push(await (await rig.api('/v1/models')).text());
  });

  const signedIn = { provider: 'chatgpt', source: 'client', configured: true };
  assert.deepEqual(JSON.parse(said[0] ?? ''), signedIn);
  const { providers } = ListModelsResponse.parse(JSON.parse(said[1] ?? ''));
  assert.deepEqual(
    providers
      .filter(({ configured }) => configured)
      .map(({ provider, models }) => [provider, models.map(({ id }) => id)]),
    [['chatgpt', ['gpt-6.2-sol', 'gpt-6.3-astra']]],
    "the models of the plan, in OpenAI's order",
  );
  assert.deepEqual([rig.sent[0]?.['code'], rig.sent[0]?.['client_id']], ['the-code', 'issued-client']);
  assert.deepEqual(await refusal(await rig.finish(rig.returned(begun))), expired, 'an address counts once');

  await rig.server.restart();
  assert.deepEqual(await rig.status(), signedIn);
  assert.deepEqual(
    rig
      .credentials()
      .secrets()
      .filter((secret) => secret.startsWith('secret-')),
    ['secret-access-1', 'secret-refresh-1'],
  );

  // OpenAI tells installations apart by this, so it stays the same after a restart.
  const again = await rig.start();
  const host = 'ext_agent_host_id';
  assert.equal(new URL(again.url).searchParams.get(host), page.searchParams.get(host));

  assert.equal((await rig.api(STATUS, 'DELETE')).status, 200);
  assert.deepEqual(await rig.status(), { provider: 'chatgpt', source: 'disabled', configured: false });
  assert.deepEqual(rig.sent.at(-1), {
    token: 'secret-refresh-1',
    token_type_hint: 'refresh_token',
    client_id: 'issued-client',
  });

  assert.doesNotMatch([logs, ...said, await storedText(rig.server.dataDir)].join('\n'), /secret-|the-code/);
});

test('a sign-in that goes wrong changes nothing, says little, and can be started again', async () => {
  await using rig = await signInRig();
  assert.deepEqual(await refusal(await rig.finish('http://127.0.0.1:1455/auth/callback')), expired, 'none is open');

  const logs = await printed(async () => {
    const first = await rig.start();
    const second = await rig.start();
    assert.deepEqual(await refusal(await rig.finish(rig.returned(first))), failed, 'a newer one took its place');
    assert.deepEqual(await refusal(await rig.finish(rig.returned(second))), expired, 'a wrong address ends it');

    const declined = rig.returned(await rig.start(), { error: 'access_denied', error_description: DETAIL });
    assert.deepEqual(await refusal(await rig.finish(declined)), failed);

    const refused = rig.returned(await rig.start());
    rig.openAi.fails = 400;
    assert.deepEqual(await refusal(await rig.finish(refused)), failed);
  });

  assert.equal((await rig.status()).source, 'none');
  assert.match(logs, /"to":"chatgpt","reason":"sign_in","status":400/);
  assert.doesNotMatch(logs, new RegExp(`${DETAIL}|the-code`));

  assert.equal((await rig.finish(rig.returned(await rig.start()))).status, 200);
  assert.equal((await rig.status()).source, 'client');
});

test('chats share one renewal of the tokens, try it again when OpenAI is down, and stop when it is refused', async () => {
  await using rig = await signInRig();
  const models = sessionModels(rig.credentials(), noImages);
  const model = models.getModel('chatgpt', 'gpt-6.2-sol');
  assert.ok(model);
  const say = () =>
    models.completeSimple(model, { messages: [{ role: 'user', content: 'Hi', timestamp: 0 }] }, { maxTokens: 100 });
  // oxlint-disable-next-line tests/no-wall-clock -- marks token expired against the live credentials clock.
  const expire = () => rig.credentials().signIn({ ...TOKENS, refresh: 'secret-old', expires: Date.now() - 1 });

  await expire();
  const answers = await Promise.all([say(), say(), say()]);
  assert.deepEqual(
    answers.map(({ provider, stopReason }) => [provider, stopReason]),
    Array.from({ length: 3 }, () => ['chatgpt', 'stop']),
  );
  assert.deepEqual(
    rig.sent.map((form) => [form['grant_type'], form['refresh_token']]),
    [['refresh_token', 'secret-old']],
  );
  assert.deepEqual(
    rig.asked.map(({ provider }) => provider),
    ['chatgpt', 'chatgpt', 'chatgpt'],
  );

  const logs = await printed(async () => {
    await expire();
    rig.openAi.fails = 503;
    const down = await say();
    assert.equal(classifyProviderError(down), 'internal', 'a run tries again after this');
    assert.equal((await rig.status()).source, 'client');
    assert.equal((await say()).stopReason, 'stop');

    await expire();
    rig.openAi.fails = 400;
    const ended = await say();
    assert.equal(failureFromDetail(ended.errorMessage).code, 'auth');
    assert.equal((await rig.status()).source, 'disabled');
    assert.doesNotMatch(`${down.errorMessage} ${ended.errorMessage}`, new RegExp(DETAIL));
  });

  assert.doesNotMatch(logs, new RegExp(`${DETAIL}|secret-`));
});

/** Holds OpenAI's next answer: `isAsked` once it was asked, and `answer` lets it go. */
function hold(openAi: Awaited<ReturnType<typeof signInRig>>['openAi']) {
  const [asked, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  Object.assign(openAi, { asked: asked.resolve, held: held.promise });

  return {
    isAsked: asked.promise,
    answer: () => {
      Object.assign(openAi, { asked: undefined, held: undefined });
      held.resolve();
    },
  };
}

test('signing out ends a sign-in under way, also one that OpenAI is about to answer', async () => {
  await using rig = await signInRig();
  const open = await rig.start();
  assert.equal((await rig.api(STATUS, 'DELETE')).status, 200);
  assert.deepEqual(await refusal(await rig.finish(rig.returned(open))), expired);

  const begun = await rig.start();
  const openAi = hold(rig.openAi);
  const finishing = rig.finish(rig.returned(begun));
  await openAi.isAsked;
  assert.equal((await rig.api(STATUS, 'DELETE')).status, 200);
  openAi.answer();
  assert.deepEqual(await refusal(await finishing), failed);
  assert.equal((await rig.status()).source, 'disabled');
});

test('a server that stops while tokens are renewed saves the new ones first', async () => {
  await using rig = await signInRig();
  // oxlint-disable-next-line tests/no-wall-clock -- marks token expired against the live credentials clock.
  await rig.credentials().signIn({ ...TOKENS, refresh: 'secret-old', expires: Date.now() - 1 });
  const models = sessionModels(rig.credentials(), noImages);
  const model = models.getModel('chatgpt', 'gpt-6.2-sol');
  assert.ok(model);
  const openAi = hold(rig.openAi);
  const stopped = new AbortController();
  const answer = models.completeSimple(
    model,
    { messages: [{ role: 'user', content: 'Hi', timestamp: 0 }] },
    { signal: stopped.signal },
  );
  await openAi.isAsked;
  stopped.abort();
  await answer.catch(() => undefined);

  const restarted = rig.server.restart();
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet window proving shutdown waits for token renewal before closing DB.
  await Bun.sleep(100);
  openAi.answer();
  await restarted;
  assert.ok(rig.credentials().secrets().includes('secret-refresh-1'));
});
