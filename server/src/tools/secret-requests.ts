/**
 * Path: server/src/tools/secret-requests.ts
 * Used by: server/src/sessions/{cut-requests,projection,thread}.ts, server/src/tools/registry.ts.
 * Purpose: request_network_secret: files a durable request to send a network secret to an API's hosts and returns at once, or changes the header for hosts already allowed. The user's answer sends the key straight to the environment, or allows the one it holds; only the outcome, by name and hosts, reaches the agent as a steering message.
 */

import {
  type AnswerSecretRequest,
  ENVIRONMENT_LIMITS,
  NetworkAccess,
  SECRET_REQUEST_LIMITS,
  SecretName,
  type SecretRequest,
  secretRequestMessage,
} from '@cloud-swe/protocol/environments';
import { secretRequestView, StoredSecretRequest } from '@cloud-swe/protocol/storage';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';

import { credentialsStub, type Env } from '../env.ts';
import { apiError, renderMessage } from '../errors.ts';
import { type FollowUpHost, followUps, newestEntry, tracked } from '../follow-ups.ts';
import { deterministicUuid } from '../ids.ts';
import { type KvLister, oneAtATime } from '../storage.ts';
import { requireSession } from '../thread-store.ts';
import { text } from '../tool-result.ts';

// With the 20 decided requests that stay visible, open ones fit Session.secretRequests.
const MAX_OPEN = 20;

const requests = followUps({
  prefix: 'secretRequest:',
  schema: StoredSecretRequest,
  item: (stored) => stored.request,
  isOpen: (request) => request.state === 'pending',
  outcome: (request) =>
    request.state === 'pending'
      ? undefined
      : { key: 'secret-request-answer:' + request.id, mode: 'steer', text: secretRequestMessage(request) },
});

const DESCRIPTION = `Have a network secret sent to an API's hosts. A network secret is an API key that the platform keeps outside the sandbox and puts in a header of your requests to those hosts. Use it when:
- A task needs a key that this session's environment doesn't have. The user enters it.
- The environment has the key, but not for the host you need, or for no host yet. The user only allows the hosts.
- An allowed host refuses the key because it wants it in another header. That needs no user and applies at once.

Usage notes:
- When it needs the user, this returns at once and the outcome arrives later as a message. Keep working on anything that doesn't depend on it; once you can't go further without it, end your turn.
- Name the env var the code reads, such as OPENAI_API_KEY, and the exact API hosts it is sent to, such as api.openai.com. The user is shown the hosts, so ask only for ones the task needs, from the docs of the service that issued the key. They are added to the hosts the secret has. Never a wildcard, an IP, GitHub or a package registry. When the host is the user's own, such as a server they run or a subdomain for their account, look for it in the variables and the code. If it isn't there, ask the user with ask_user_question; never guess it.
- The user doesn't know the header, so find it in the API's docs. header is the one that carries the key, and format is what that header holds, with {key} where the key goes. The platform writes the whole header, so a wrong format is refused as a bad key.
- For HTTP Basic, use the format "Basic {base64}" and say in the reason to enter user:password, which the platform encodes. Ask for a user name the code also needs elsewhere, such as an account ID in a URL, as a normal variable.
- The key must travel in a header made for keys; one in a URL or body, or used to sign requests, can't be a network secret.
- A secret has one header for all its hosts, one host takes one key per header, and an environment's network secrets cover ${ENVIRONMENT_LIMITS.hosts} hosts in all.
- You never see the value: once stored, the env var holds a placeholder that works like the real key on the allowed hosts.`;

const parameters = obj({
  name: str({
    description: 'The env var name the code reads, such as OPENAI_API_KEY',
    maxLength: ENVIRONMENT_LIMITS.secretNameLength,
  }),
  hosts: arr(
    str({ description: 'An exact API host, such as api.openai.com', maxLength: ENVIRONMENT_LIMITS.hostLength }),
    { minItems: 1, maxItems: ENVIRONMENT_LIMITS.hosts },
  ),
  header: opt(
    str({
      description: 'The header that carries the key; default what the secret has, or Authorization for a new one',
    }),
  ),
  format: opt(
    str({
      description:
        'What the header holds, such as "Token {key}"; default "Bearer {key}" for Authorization and "{key}" for any other header',
    }),
  ),
  newKey: opt(
    bool({
      description: 'True when the stored key itself is wrong, such as expired or revoked, so the user enters a new one',
    }),
  ),
  reason: str({
    description: 'Why the task needs it, shown to the user',
    maxLength: SECRET_REQUEST_LIMITS.reason,
  }),
});

const issue = (error: { issues: { message: string }[] }) => error.issues[0]?.message ?? 'invalid';

/** Model callers only: a codemode script could never receive the outcome. */
export function secretRequestTool(host: Pick<FollowUpHost, 'storage'> & { env: Pick<Env, 'CREDENTIALS'> }) {
  return defineTool({
    name: 'request_network_secret',
    description: DESCRIPTION,
    parameters,
    callers: ['model'],
    // The ID derives from the call ID, so a replay finds the record instead of filing another, and setting a header
    // twice is setting it once.
    replay: 'safe',
    async execute(args, api, context) {
      const { environment } = await requireSession(host.storage);

      if (!environment) return text(renderMessage('no_environment'), true);
      const name = SecretName.safeParse(args.name);
      const access = NetworkAccess.safeParse({ hosts: args.hosts, header: args.header, format: args.format });
      const reason = args.reason.trim();

      if (!name.success) return text(`Invalid name: ${issue(name.error)}`, true);

      if (!access.success)
        return text(`Invalid ${String(access.error.issues[0]?.path[0])}: ${issue(access.error)}`, true);

      if (!reason) return text('Give a reason the user can judge', true);
      const id = await deterministicUuid('secret-request:' + api.callId);

      if (!(await requests.read(host.storage, id))) {
        const { hosts } = access.data;

        const answer = await credentialsStub(host.env).requestNetworkAccess(
          environment,
          name.data,
          access.data,
          args.newKey ?? false,
        );

        if ('error' in answer) return text(renderMessage(answer.error), true);

        if (!answer.ask)
          return text(
            answer.changed
              ? `${name.data} now goes to ${hosts.join(', ')} in the header you gave. Commands you start from now on use it; try the request again.`
              : `${name.data} already goes to ${hosts.join(', ')} in that header. If it is refused, check the header in the API's docs, or call this again with newKey when the key itself is wrong.`,
          );

        // Read before the count, so no other wait sits between counting and writing.
        const afterEntry = await newestEntry(api, context);

        if ((await requests.openCount(host.storage)) >= MAX_OPEN)
          return text(`${MAX_OPEN} secret requests are already waiting for the user.`, true);

        await requests.write(host.storage, {
          delivered: false,
          afterEntry,
          request: {
            id,
            environment,
            name: name.data,
            hosts: answer.hosts,
            header: answer.header,
            format: answer.format,
            ...(answer.saved && { saved: true }),
            reason,
            state: 'pending',
            createdAt: new Date().toISOString(),
          },
        });
      }

      return text(
        `Your request for ${name.data} was sent to the user, and the outcome arrives later as a message. Keep working on anything that doesn't depend on it. Once you can't go further without it, end your turn.`,
      );
    },
  });
}

export const secretRequestProjection = async (storage: KvLister): Promise<SecretRequest[]> =>
  (await requests.visible(storage)).map(secretRequestView);

export type SecretAnswerHost = FollowUpHost & { env: Pick<Env, 'CREDENTIALS'> };

export const deliverSecretAnswers = (host: FollowUpHost) => requests.deliverAll(host);

export const dropCutSecretRequests = requests.dropCut;

// Per Thread: an answer waits for the one before it, whose Credentials call lets other requests in before it decides.
const answerInTurn = oneAtATime();

/**
 * The first answer wins. A key goes straight to the environment and is never written here. A refused delivery is left to
 * the delivery job.
 */
export const answerSecretRequest = (host: SecretAnswerHost, id: string, answer: AnswerSecretRequest) =>
  answerInTurn(host.storage, () => tracked(host.storage, () => decide(host, id, answer)));

async function decide(host: SecretAnswerHost, id: string, answer: AnswerSecretRequest): Promise<Response> {
  let stored = await requests.read(host.storage, id);

  if (!stored) return apiError('secret_request_not_found');

  if (stored.request.state === 'pending') {
    const { request } = stored;
    const decidedAt = new Date().toISOString();
    let next: StoredSecretRequest['request'] = { ...request, state: 'declined', decidedAt };

    if (!('decline' in answer)) {
      // A saved key is only allowed; a missing one has to come with the answer.
      if ('allow' in answer !== (request.saved ?? false)) return apiError('invalid_request');
      const { environment, name, hosts, header, format } = request;
      const change = { hosts, header, format, ...('value' in answer && { value: answer.value }) };
      const result = await credentialsStub(host.env).setNetworkSecret(environment, name, change);

      if ('error' in result) return apiError(result.error);
      next = { ...request, state: 'provided', decidedAt };
    }

    // Armed before the outcome is saved, so a crash right after still leaves a job to deliver it.
    await host.armDelivery();
    stored = await requests.write(host.storage, { ...stored, request: next, delivered: false });
    host.changed();
  }

  await requests.deliver(host, stored);

  return Response.json(secretRequestView(stored.request));
}
