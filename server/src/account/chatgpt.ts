import { FinishChatGptSignInRequest, StartChatGptSignInResponse } from '@cloud-swe/protocol/credentials';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Hono } from 'hono';
import type { z } from 'zod';

import { oneAtATime, untilAborted } from '../lib/concurrency.ts';
import { failure, logCallFailed, parseBody, respond, type Result, success } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { type Credentials, tokenStatus } from './credentials.ts';

/** How long OpenAI's page may stay open before its answer is refused. */
const SIGN_IN_MS = 600_000;

const OAUTH = openaiProvider().auth.oauth;

/** A sign-in under way, kept in memory alone: after a restart it is started again. */
type SignIn = {
  /** Takes the address that OpenAI sent the browser to. */
  paste: (url: string) => void;
  /** Once the tokens are saved. Rejects when it failed, was replaced or took too long. */
  done: Promise<void>;
  stop: () => void;
};

/**
 * Signs the server in to ChatGPT, over the way that OpenAI documents for agents and pi-ai has built. The person does it in
 * a client: OpenAI sends their browser to a port of the device it runs on, which can't be the server, so the client hands
 * that address over. pi-ai listens on the same port here while a sign-in goes on, on loopback, which nobody needs.
 */
export class ChatGptSignIns {
  readonly #credentials: Credentials;
  readonly #deviceId: string;
  readonly #inTurn = oneAtATime();
  #open: SignIn | undefined;

  /** OpenAI knows an installation by an ID, which must stay the same. */
  constructor(credentials: Credentials, installationId: string) {
    this.#credentials = credentials;
    this.#deviceId = deterministicUuid(`chatgpt:${installationId}`);
  }

  start(): Promise<Result<z.infer<typeof StartChatGptSignInResponse>>> {
    return this.#inTurn('start', async () => {
      // It holds the port until it has ended.
      await this.close();

      try {
        const url = await this.#begin();

        return success(
          StartChatGptSignInResponse.parse({ url, redirectUrl: new URL(url).searchParams.get('redirect_uri') }),
        );
      } catch (error) {
        return this.#failed('sign_in_start', error);
      }
    });
  }

  /** Opens a sign-in, and answers with the page for the person. */
  async #begin(): Promise<string> {
    if (!OAUTH) throw new Error('pi-ai has no sign-in with ChatGPT');
    const page = Promise.withResolvers<string>();
    const pasted = Promise.withResolvers<string>();
    const stopped = new AbortController();
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(SIGN_IN_MS)]);

    const login = OAUTH.login(
      {
        signal,
        notify: (event) => {
          if (event.type === 'auth_url') page.resolve(event.url);
        },
        prompt: (prompt) => untilAborted(pasted.promise, prompt.signal),
      },
      { agentName: 'Cloud SWE', getDeviceId: () => this.#deviceId },
    );

    const done = login
      .then((tokens) => this.#credentials.signIn(tokens))
      .finally(() => {
        if (this.#open === signIn) this.#open = undefined;
      });

    const signIn: SignIn = { paste: pasted.resolve, done, stop: () => stopped.abort() };
    this.#open = signIn;
    // Whoever waits for it hears of a failure. One that nobody finishes just ends.
    done.catch(page.reject);

    return page.promise;
  }

  /** Ends the sign-in with the address that OpenAI sent the browser to. */
  async finish(url: string): Promise<Result<null>> {
    const signIn = this.#open;

    if (!signIn) return failure('invalid_sign_in_code');
    signIn.paste(url);

    try {
      await signIn.done;

      return success(null);
    } catch (error) {
      return this.#failed('sign_in', error);
    }
  }

  // What went wrong can quote OpenAI's answer, so only its status is told.
  #failed(reason: string, error: unknown) {
    logCallFailed('chatgpt', { reason, status: tokenStatus(error) });

    return failure('chatgpt_sign_in_failed');
  }

  /** Signs out. A sign-in under way ends first, or it would sign in again. */
  signOut(): Promise<void> {
    return this.#inTurn('start', async () => {
      await this.close();
      await this.#credentials.signOut();
    });
  }

  /** Drops a sign-in under way, and waits until it has let go of its port. */
  async close(): Promise<void> {
    const signIn = this.#open;
    signIn?.stop();
    await signIn?.done.catch(() => undefined);
  }
}

const SIGN_IN = '/v1/credentials/models/chatgpt/sign-in';

export function chatGptRoutes(app: Hono, chatGpt: ChatGptSignIns, credentials: Credentials) {
  app.post(SIGN_IN, async (c) => {
    c.header('Cache-Control', 'no-store');
    const started = await chatGpt.start();

    return started.ok ? c.json(started.value) : respond(started);
  });

  app.post(`${SIGN_IN}/finish`, async (c) => {
    c.header('Cache-Control', 'no-store');
    const { url } = await parseBody(c, FinishChatGptSignInRequest);
    const finished = await chatGpt.finish(url);

    return finished.ok ? c.json(credentials.modelStatus('chatgpt')) : respond(finished);
  });
}
