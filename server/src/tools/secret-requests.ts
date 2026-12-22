/**
 * Path: server/src/tools/secret-requests.ts
 * Used by: server/src/sessions/{controller,conversations,projection}.ts, server/src/tools/registry.ts.
 * Purpose: request_network_secret: files a durable request for a network secret and returns at once. The user's answer sends the value straight to the environment; only the outcome, by name and hosts, reaches the agent as a steering message.
 */

import {
  type AnswerSecretRequest,
  defaultFormat,
  ENVIRONMENT_LIMITS,
  HeaderFormat,
  HeaderName,
  SECRET_REQUEST_LIMITS,
  SecretHosts,
  SecretName,
  type SecretRequest,
  secretRequestMessage,
  SetNetworkSecretRequest,
} from '@cloud-swe/protocol/environments';
import { secretRequestView, StoredSecretRequest } from '@cloud-swe/protocol/storage';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';

import { setNetworkSecret } from '../environments.ts';
import { failure, renderMessage, type Result, success } from '../errors.ts';
import { type FollowUpHost, followUps, newestEntry } from '../follow-ups.ts';
import { deterministicUuid } from '../ids.ts';
import type { SessionStore } from '../session-store.ts';
import { text } from '../tool-result.ts';

// With the 20 decided requests that stay visible, open ones fit Session.secretRequests.
const MAX_OPEN = 20;

const requests = followUps({
  name: 'secret',
  schema: StoredSecretRequest,
  item: (stored) => stored.request,
  outcome: (request) =>
    request.state === 'pending'
      ? undefined
      : { key: 'secret-request-answer:' + request.id, mode: 'steer', text: secretRequestMessage(request) },
});

const DESCRIPTION = `Ask the user for a network secret: an API key that the platform keeps outside the sandbox and adds to requests for the hosts it is allowed for. Use it when a task needs a key that this session's environment doesn't have.

Usage notes:
- This returns at once. The user enters the value and confirms the hosts, and the outcome arrives later as a message. Keep working on anything that doesn't depend on it; once you can't go further without it, end your turn.
- Name the env var the code reads, such as OPENAI_API_KEY, and the exact API hosts it is sent to, such as api.openai.com. Never a wildcard, an IP, GitHub or a package registry.
- header is the request header that carries the key (default Authorization), and format is what that header holds, with {key} where the key goes. Check the API's docs: the platform writes the whole header, so a wrong format is refused as a bad key.
- For HTTP Basic, use the format "Basic {base64}" and say in the reason that the value to enter is user:password.
- The key must travel in a header; one in a query or body, or used to sign requests, can't be a network secret.
- One host takes one key per header, and an environment's network secrets cover ${ENVIRONMENT_LIMITS.hosts} hosts in all.
- You never see the value: once stored, the env var holds a placeholder that works like the real key on the confirmed hosts.`;

const parameters = obj({
  name: str({
    description: 'The env var name the code reads, such as OPENAI_API_KEY',
    maxLength: ENVIRONMENT_LIMITS.secretNameLength,
  }),
  hosts: arr(
    str({ description: 'An exact API host, such as api.openai.com', maxLength: ENVIRONMENT_LIMITS.hostLength }),
    { minItems: 1, maxItems: ENVIRONMENT_LIMITS.hosts },
  ),
  header: opt(str({ description: 'The header that carries the key; default Authorization' })),
  format: opt(
    str({
      description:
        'What the header holds, such as "Token {key}"; default "Bearer {key}" for Authorization and "{key}" for any other header',
    }),
  ),
  reason: str({
    description: 'Why the task needs it, shown to the user',
    maxLength: SECRET_REQUEST_LIMITS.reason,
  }),
});

const issue = (error: { issues: { message: string }[] }) => error.issues[0]?.message ?? 'invalid';

/** Model callers only: a codemode script could never receive the outcome. */
export function secretRequestTool(store: SessionStore) {
  return defineTool({
    name: 'request_network_secret',
    description: DESCRIPTION,
    parameters,
    callers: ['model'],
    // The ID derives from the call ID, so a replay finds the record instead of filing another.
    replay: 'safe',
    async execute(args, api, context) {
      const session = store.requireSession();

      if (!session.environment) return text(renderMessage('no_environment'), true);
      const name = SecretName.safeParse(args.name);
      const hosts = SecretHosts.safeParse(args.hosts);
      const header = HeaderName.safeParse(args.header);
      const format = HeaderFormat.optional().safeParse(args.format);
      const reason = args.reason.trim();

      if (!name.success) return text(`Invalid name: ${issue(name.error)}`, true);

      if (!hosts.success) return text(`Invalid hosts: ${issue(hosts.error)}`, true);

      if (!header.success) return text(`Invalid header: ${issue(header.error)}`, true);

      if (!format.success) return text(`Invalid format: ${issue(format.error)}`, true);

      if (!reason) return text('Give a reason the user can judge', true);
      const id = await deterministicUuid('secret-request:' + api.callId);

      if (!requests.read(store, id)) {
        // Read before the count, so nothing else runs between counting and writing.
        const afterEntry = await newestEntry(api, context);

        if (requests.openCount(store) >= MAX_OPEN)
          return text(`${MAX_OPEN} secret requests are already waiting for the user.`, true);

        requests.write(store, {
          delivered: false,
          afterEntry,
          request: {
            id,
            environment: session.environment,
            name: name.data,
            hosts: hosts.data,
            header: header.data,
            format: format.data ?? defaultFormat(header.data),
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

export const secretRequestProjection = (store: SessionStore): SecretRequest[] =>
  requests.visible(store).map(secretRequestView);

export const deliverSecretAnswers = (host: FollowUpHost) => requests.deliverAll(host);

export const dropCutSecretRequests = requests.dropCut;

/**
 * The first answer wins. A value goes straight to the environment and is never written here; the stored request keeps
 * only the confirmed hosts. A refused delivery is left to the delivery job.
 */
export async function answerSecretRequest(
  host: FollowUpHost,
  id: string,
  answer: AnswerSecretRequest,
): Promise<Result<SecretRequest>> {
  let stored = requests.read(host.store, id);

  if (!stored) return failure('secret_request_not_found');

  if (stored.request.state === 'pending') {
    const { request } = stored;
    const decidedAt = new Date().toISOString();
    let next: StoredSecretRequest['request'] = { ...request, state: 'declined', decidedAt };

    if ('value' in answer) {
      const { header, format } = request;
      const secret = SetNetworkSecretRequest.safeParse({ ...answer, header, format });

      // The key alone was checked with the answer; here it is checked in its header, where it can still be too long.
      if (!secret.success) return failure('invalid_request');
      const result = setNetworkSecret(host.store.db, request.environment, request.name, secret.data);

      if ('error' in result) return failure(result.error);
      next = { ...request, state: 'provided', confirmedHosts: answer.hosts, decidedAt };
    }

    stored = requests.write(host.store, { ...stored, request: next, delivered: false });
    host.armDelivery();
    host.changed();
  }

  await requests.deliver(host, stored);

  return success(secretRequestView(stored.request));
}
