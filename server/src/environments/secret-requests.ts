import {
  type AnswerSecretRequest,
  ENVIRONMENT_LIMITS,
  SECRET_REQUEST_LIMITS,
  SecretName,
  SecretRequest,
} from '@cloud-swe/protocol/environments';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';

import { type FollowUpHost, followUps, newestEntry } from '../core/follow-ups.ts';
import type { SessionStore } from '../core/session-store.ts';
import { failure, renderMessage, success } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { invalid, text } from '../lib/tool-result.ts';
import { requestNetworkAccess, setNetworkSecret } from './environments.ts';
import { NetworkAccess } from './key-header.ts';

/** How a decided request reads to the model. Names and hosts only. */
function secretRequestMessage({ name, state, hosts, saved }: SecretRequest): string {
  const to = hosts.join(', ');

  if (state === 'declined') {
    return `The user declined to ${saved ? `allow the network secret ${name} for ${to}` : `provide the network secret ${name}`}. Don't ask for it again unless they bring it up.`;
  }

  return saved
    ? `The user allowed the network secret ${name} for ${to}. Commands you start from now on can use it there; use it exactly like the real key.`
    : `The user stored the network secret ${name} for ${to}. Commands you start from now on have ${name} set to a placeholder; use it exactly like the real key.`;
}

// With the 20 decided requests that stay visible, open ones fit Session.secretRequests.
const MAX_OPEN = 20;

export const secretRequests = followUps({
  name: 'secret',
  field: 'request',
  schema: SecretRequest,
  outcome: 'secret-request-answer',
  message: secretRequestMessage,
  notFound: 'secret_request_not_found',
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

/** Model callers only: a codemode script could never receive the outcome. */
export function secretRequestTool(store: SessionStore) {
  return defineTool({
    name: 'request_network_secret',
    description: DESCRIPTION,
    parameters,
    callers: ['model'],
    // The ID derives from the call ID, so a replay finds the record instead of filing another, and setting a header
    // twice is setting it once.
    replay: 'safe',
    async execute(args, api, context) {
      const { environment } = store.requireSession();

      if (!environment) return text(renderMessage('no_environment'), true);
      const name = SecretName.safeParse(args.name);
      const access = NetworkAccess.safeParse({ hosts: args.hosts, header: args.header, format: args.format });
      const reason = args.reason.trim();

      if (!name.success) return text(invalid(name.error, 'name'), true);
      if (!access.success) return text(invalid(access.error), true);
      if (!reason) return text('Give a reason the user can judge', true);
      const id = deterministicUuid('secret-request:' + api.callId);

      if (!secretRequests.has(store, id)) {
        const { hosts } = access.data;

        const asked = requestNetworkAccess(store.db, environment, name.data, access.data, args.newKey ?? false);

        if (!asked.ok) return text(renderMessage(asked.code), true);
        const answer = asked.value;

        if (!answer.ask)
          return text(
            answer.changed
              ? `${name.data} now goes to ${hosts.join(', ')} in the header you gave. Commands you start from now on use it; try the request again.`
              : `${name.data} already goes to ${hosts.join(', ')} in that header. If it is refused, check the header in the API's docs, or call this again with newKey when the key itself is wrong.`,
          );

        // Read before the count, so nothing else runs between counting and writing.
        const afterEntry = await newestEntry(api, context);

        if (secretRequests.openCount(store) >= MAX_OPEN)
          return text(`${MAX_OPEN} secret requests are already waiting for the user.`, true);

        const { hosts: asks, header, format, saved } = answer;

        secretRequests.file(
          store,
          {
            id,
            environment,
            name: name.data,
            hosts: asks,
            header,
            format,
            ...(saved && { saved }),
            reason,
            state: 'pending',
            createdAt: new Date().toISOString(),
          },
          afterEntry,
        );
      }

      return text(
        `Your request for ${name.data} was sent to the user, and the outcome arrives later as a message. Keep working on anything that doesn't depend on it. Once you can't go further without it, end your turn.`,
      );
    },
  });
}

/** A key goes straight to the environment and is never written here. */
export const answerSecretRequest = (host: FollowUpHost, id: string, answer: AnswerSecretRequest) =>
  secretRequests.decide(host, id, (request) => {
    const decidedAt = new Date().toISOString();

    if ('decline' in answer) return success({ ...request, state: 'declined', decidedAt });

    // A saved key is only allowed; a missing one has to come with the answer.
    if ('allow' in answer !== (request.saved ?? false)) return failure('invalid_request');
    const { environment, name, hosts, header, format } = request;
    const change = { hosts, header, format, ...('value' in answer && { value: answer.value }) };
    const result = setNetworkSecret(host.store.db, environment, name, change);

    return result.ok ? success({ ...request, state: 'provided', decidedAt }) : result;
  });
