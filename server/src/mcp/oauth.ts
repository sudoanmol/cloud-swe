import { randomBytes } from 'node:crypto';

import { McpUrl } from '@cloud-swe/protocol/mcp';
import {
  auth,
  type AuthProvider,
  extractWWWAuthenticateParams,
  type FetchLike,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/client';

import type { Env } from '../env.ts';
import { singleFlight, timeoutSignal } from '../lib/concurrency.ts';
import { sameSecret } from '../lib/ids.ts';
import { boundedFetch } from './bounded-fetch.ts';
import type { Grant, McpServers } from './servers.ts';

/** How long the provider's page may stay open before its answer is refused. */
const SIGN_IN_MS = 600_000;

/** What a refused request says about where to sign in, and for what. */
type Challenge = Pick<ReturnType<typeof extractWWWAuthenticateParams>, 'resourceMetadataUrl' | 'scope'>;

/** The server wants a sign-in that only a person can do. */
export class SignInNeeded extends Error {
  readonly challenge: Challenge;

  constructor(challenge: Challenge = {}) {
    super('Sign-in needed');
    this.challenge = challenge;
  }
}

/** The provider could not be asked for a new token. The sign-in may still be good. */
export class ProviderDown extends Error {}

/** A sign-in under way, kept in memory alone: after a restart it is started again. */
type SignIn = {
  state: string;
  expiresAt: number;
  client: Grant['client'] | undefined;
  verifier: string;
  // Which provider was asked, so that the answer is redeemed at the same one.
  discovery: OAuthDiscoveryState | undefined;
  url: string | undefined;
};

/** Signs the server in to MCP servers with OAuth, with the SDK's client. */
export class McpSignIns {
  readonly #env: Env;
  readonly #servers: McpServers;
  /** By the server's configuration. A new one replaces the one before it. */
  readonly #open = new Map<string, SignIn>();
  readonly #refreshes = singleFlight<void>();

  constructor(env: Env, servers: McpServers) {
    this.#env = env;
    this.#servers = servers;
  }

  /**
   * What the SDK reads and saves of one server's grant. Without `signIn` it can only refresh one: a provider that wants
   * a person ends in SignInNeeded.
   */
  #provider(id: string, name: string, signIn?: SignIn): OAuthClientProvider {
    const redirectUrl = `${this.#env.APP_URL}/v1/mcp/servers/${name}/callback`;
    const grant = () => this.#servers.configured(id)?.grant;
    const client = () => signIn?.client ?? grant()?.client;

    const interactive = () => {
      if (!signIn) throw new SignInNeeded();

      return signIn;
    };

    return {
      redirectUrl,
      clientMetadata: {
        client_name: 'Cloud SWE',
        redirect_uris: [redirectUrl],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      // Its warnings can quote the provider's answers.
      sdkLogger: {},
      state: () => interactive().state,
      clientInformation: client,
      saveClientInformation: (information) => {
        interactive().client = information;
      },
      tokens: () => grant()?.tokens,
      saveTokens: (tokens) => {
        const known = client();
        if (known) this.#servers.saveGrant(id, { client: known, tokens });
      },
      redirectToAuthorization: (url) => {
        interactive().url = url.href;
      },
      saveCodeVerifier: (verifier) => {
        interactive().verifier = verifier;
      },
      codeVerifier: () => interactive().verifier,
      discoveryState: () => signIn?.discovery,
      saveDiscoveryState: (discovery) => {
        if (signIn) signIn.discovery = discovery;
      },
      invalidateCredentials: (scope) => {
        const known = client();

        if (scope === 'client' || scope === 'all') {
          if (signIn) signIn.client = undefined;
          this.#servers.saveGrant(id, undefined);
        } else if (scope === 'tokens' && known) this.#servers.saveGrant(id, { client: known });
      },
    };
  }

  /**
   * For the requests of a sign-in. Where they go is what the MCP server and its provider say, so they may reach this
   * machine only when the MCP server is on it, and are not sent on to another address.
   */
  #fetch(serverUrl: string) {
    const isLocal = new URL(serverUrl).protocol === 'http:';

    return (url: string | URL, init?: RequestInit) => {
      if (!McpUrl.safeParse(String(url)).success || (!isLocal && new URL(url).protocol === 'http:'))
        throw new Error('A sign-in address is neither https nor on the same machine as its server');

      return fetch(url, { ...init, redirect: 'manual', signal: timeoutSignal(this.#env.MCP_CONNECT_MS) });
    };
  }

  /** What gives a connection the server's token, and refreshes it once the server refuses it. */
  connection(id: string, name: string): { fetch: FetchLike; authProvider: AuthProvider } {
    const tokens = () => this.#servers.configured(id)?.grant?.tokens;
    // The token each answer was for, so that one refused late doesn't have a newer one refreshed.
    const sent = new WeakMap<Response, string | null>();

    const request = async (url: string | URL, init?: RequestInit) => {
      const response = await boundedFetch(url, init);
      sent.set(response, new Headers(init?.headers).get('authorization'));

      return response;
    };

    const authProvider: AuthProvider = {
      token: () => Promise.resolve(tokens()?.access_token),
      onUnauthorized: async ({ response, serverUrl }) => {
        const challenge = extractWWWAuthenticateParams(response);
        const current = tokens();

        if (current && sent.get(response) !== `Bearer ${current.access_token}`) return;
        if (current?.refresh_token === undefined) throw new SignInNeeded(challenge);

        // Shared by every call that was refused, and finished also when they are stopped: a refresh token is often good
        // for one use, and an answer nobody saves would sign the server out.
        await this.#refreshes.run(id, async () => {
          const ask = this.#fetch(serverUrl.href);
          // Of the last request, which is the one for the token when the SDK gives up.
          let isDown = false;

          try {
            await auth(this.#provider(id, name), {
              serverUrl,
              resourceMetadataUrl: challenge.resourceMetadataUrl,
              fetchFn: async (url, init) => {
                isDown = true;
                const answer = await ask(url, init);
                isDown = answer.status >= 500;

                return answer;
              },
            });
          } catch (error) {
            // The SDK then asks for a new sign-in, though this one was not refused.
            if (isDown) throw new ProviderDown();
            throw error instanceof SignInNeeded ? new SignInNeeded(challenge) : error;
          }
        });
      },
    };

    return { fetch: request, authProvider };
  }

  /** Starts a sign-in, and gives the address of the provider's page for the person to open. */
  async start(id: string, name: string, serverUrl: string, { resourceMetadataUrl, scope }: Challenge) {
    const signIn: SignIn = {
      state: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + SIGN_IN_MS,
      client: this.#servers.configured(id)?.grant?.client,
      verifier: '',
      discovery: undefined,
      url: undefined,
    };

    await auth(this.#provider(id, name, signIn), {
      serverUrl,
      resourceMetadataUrl,
      scope,
      fetchFn: this.#fetch(serverUrl),
      forceReauthorization: true,
    });

    this.#open.set(id, signIn);

    return signIn.url;
  }

  /** Redeems what the provider's page came back with. False for an answer to no sign-in, a late one or a refused one. */
  async finish(id: string, name: string, serverUrl: string, answer: { code: string; state: string; iss?: string }) {
    const signIn = this.#open.get(id);

    if (!signIn || signIn.expiresAt <= Date.now() || !sameSecret(answer.state, signIn.state)) return false;
    // One answer counts, whether or not it is good.
    this.#open.delete(id);

    await auth(this.#provider(id, name, signIn), {
      serverUrl,
      authorizationCode: answer.code,
      iss: answer.iss,
      fetchFn: this.#fetch(serverUrl),
    });

    return true;
  }
}
