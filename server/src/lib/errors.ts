// Every API error is defined here and nowhere else: wire code (the key), HTTP status, and the message a client shows.

import { ApiError, type ApiErrorCode } from '@cloud-swe/protocol';
import { ENVIRONMENT_LIMITS } from '@cloud-swe/protocol/environments';
import { MCP_LIMITS } from '@cloud-swe/protocol/mcp';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';

type ErrorParams = Record<string, string | number>;

const API_ERRORS = {
  unauthorized: { status: 401, message: 'You are not signed in. Check your access token and try again.' },
  request_too_large: { status: 413, message: 'That request is too large. Shorten it and try again.' },
  invalid_request: { status: 400, message: "That request wasn't valid. Check it and try again." },
  invalid_cursor: { status: 400, message: 'That page of results is no longer valid. Reload the list and try again.' },
  unknown_template: { status: 400, message: "That sandbox template isn't available. Pick another one and try again." },
  unknown_environment: {
    status: 400,
    message: "That environment doesn't exist. Create it or pick another one, then try again.",
  },
  environment_not_found: { status: 404, message: "That environment doesn't exist. It may have been deleted." },
  environment_limit: {
    status: 409,
    message: 'You have reached the limit for environments or their secrets. Remove one, then try again.',
  },
  secret_name_conflict: {
    status: 409,
    message: 'That name is already used by the other kind of secret in this environment. Pick another name.',
  },
  network_secret_unfit: {
    status: 400,
    message:
      "That key is too long for a request header, or has characters one can't carry. Check that it's the whole key and nothing else.",
  },
  network_secret_missing: {
    status: 409,
    message: 'That key is no longer in the environment. Decline this request, and the agent can ask you for the key.',
  },
  network_host_limit: {
    status: 409,
    message: `An environment's network secrets can cover ${ENVIRONMENT_LIMITS.hosts} hosts in all. Store the key that matters least as a variable instead, which the agent can read.`,
  },
  network_header_conflict: {
    status: 409,
    message:
      'Another network secret already goes to that host in the same header. Replace that one, or store this key as a variable, which the agent can read.',
  },
  mcp_server_not_found: { status: 404, message: "That MCP server doesn't exist. It may have been removed." },
  mcp_server_limit: {
    status: 409,
    message: `You have reached the limit of ${MCP_LIMITS.servers} MCP servers. Remove one, then try again.`,
  },
  no_environment: {
    status: 409,
    message: 'This session has no environment. Start a session with an environment to store secrets.',
  },
  unknown_model: { status: 400, message: "That model isn't available. Pick another one and try again." },
  unsupported_provider: { status: 400, message: "That provider isn't supported." },
  not_found: { status: 404, message: "We couldn't find what you asked for." },
  session_not_found: { status: 404, message: "That session doesn't exist. It may have been removed." },
  operation_not_found: { status: 404, message: "We couldn't find that action. Check its ID and try again." },
  question_not_found: { status: 404, message: "That question doesn't exist. It may have been removed." },
  secret_request_not_found: { status: 404, message: "That secret request doesn't exist. It may have been removed." },
  conversation_not_found: {
    status: 404,
    message: "That conversation doesn't exist in this session. Reload the session and try again.",
  },
  conversation_not_active: {
    status: 409,
    message: 'This session has moved on to another conversation. Reload the session and continue there.',
  },
  entry_not_found: {
    status: 404,
    message: "That point in the conversation wasn't found. Reload the conversation and try again.",
  },
  attachment_not_found: {
    status: 404,
    message: "We couldn't find that image. Upload it again, then send your message.",
  },
  path_not_found: { status: 404, message: "That file or folder isn't in the sandbox." },
  repo_not_found: { status: 404, message: "That repository isn't in this session. Pick one of its repositories." },
  ref_not_found: {
    status: 404,
    message: "That branch or commit isn't in the repository. Pick another one to compare with.",
  },
  background_command_not_found: {
    status: 404,
    message: "That background command doesn't exist. It may have ended long ago and been removed.",
  },
  attachment_too_large: { status: 413, message: 'That image is too large. Shrink it and try again.' },
  attachment_dimensions_too_large: {
    status: 422,
    message: 'That image is too many pixels wide or tall for the model. Shrink it and try again.',
  },
  attachment_type_unsupported: {
    status: 415,
    message: "That file type can't be attached. Attach a PNG, JPEG, GIF or WebP image.",
  },
  invalid_sign_in_code: { status: 400, message: 'That sign-in expired or was already used. Sign in again.' },
  invalid_redirect: {
    status: 400,
    message: "This sign-in can't return to your app. Update the app, then sign in again.",
  },
  github_identity_missing: {
    status: 409,
    message: "The server doesn't have your GitHub profile yet. Sign out, then sign in again.",
  },
  github_unavailable: { status: 503, message: "Couldn't reach GitHub. Try again in a moment." },
  operation_conflict: {
    status: 409,
    message: 'That action ID was already used for something different. Start the action again.',
  },
  run_not_active: {
    status: 409,
    message: "That work already finished or isn't running, so there is nothing to cancel.",
  },
  compaction_running: { status: 409, message: 'This session is already compacting. Wait for it to finish.' },
  nothing_to_compact: { status: 409, message: 'This chat is too short to compact yet. Try again once it is longer.' },
  session_busy: {
    status: 409,
    message: 'This session is still working. Wait for it to finish, or send your message as a follow-up.',
  },
  session_not_idle: {
    status: 409,
    message: 'This session is still working. Wait for it to finish, or cancel the run, then try again.',
  },
  session_settling: {
    status: 409,
    message: 'This session is still wrapping up earlier work. Wait a moment, then try again.',
  },
  input_queue_full: {
    status: 409,
    message: 'Too many messages are waiting in this session. Wait for some to finish, then try again.',
  },
  sandbox_limit_reached: {
    status: 409,
    message: "You've reached your limit of {limit} running sandboxes. Wait for one to stop, then try again.",
  },
  sandbox_no_memory: {
    status: 503,
    message: 'The sandbox server has no memory left. Wait for other chats to finish, then try again.',
  },
  sandbox_no_machine: {
    status: 503,
    message: "The sandbox service can't start any sandboxes right now. Try again in a few minutes.",
  },
  sandbox_no_starts: {
    status: 503,
    message: 'The sandbox service has too few starts left for now. Try again later.',
  },
  sandbox_too_many: {
    status: 503,
    message: 'The sandbox service allows no more at once. Wait for other chats to finish, then try again.',
  },
  sandbox_not_ready: { status: 503, message: "This session's sandbox isn't ready yet. Try again in a moment." },
  sandbox_deleted: {
    status: 409,
    message: "This session's sandbox was deleted after a long time asleep. Send a message to start a new one.",
  },
  sandbox_unreachable: { status: 503, message: "We couldn't reach the sandbox service. Try again in a moment." },
  sandbox_not_configured: {
    status: 503,
    message: "Sandboxes aren't set up on the server yet. Finish the setup, then try again.",
  },
  sandbox_creation_unconfirmed: {
    status: 503,
    message: "We couldn't confirm whether your sandbox was created. Check your sandboxes, then start a new session.",
  },
  sandbox_refused: {
    status: 503,
    message:
      'The sandbox service declined to create a sandbox. Check your sandbox account and settings, then try again.',
  },
  model_unavailable: {
    status: 503,
    message: 'Add your {provider} API key in Settings, then try again.',
  },
  cancel_unconfirmed: { status: 503, message: "We couldn't confirm the work was stopped. Try cancelling again." },
  internal_error: { status: 500, message: 'Something went wrong on our side. Try again in a moment.' },
} satisfies Record<ApiErrorCode, { status: ContentfulStatusCode; message: string }>;

/** Fills `{name}` placeholders in a catalog message. */
export function renderMessage(code: ApiErrorCode, params: ErrorParams = {}): string {
  return API_ERRORS[code].message.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''));
}

export function apiError(code: ApiErrorCode, params?: ErrorParams): Response {
  return Response.json(ApiError.parse({ error: { code, message: renderMessage(code, params) } }), {
    status: API_ERRORS[code].status,
  });
}

/** An API error a domain call ends in, as plain data until `respond` makes it a response. */
export type ApiFailure = { ok: false; code: ApiErrorCode; params?: ErrorParams };

/** What a domain call returns instead of a response: its value, or the API error. */
export type Result<T> = { ok: true; value: T } | ApiFailure;

export const failure = (code: ApiErrorCode, params?: ErrorParams): ApiFailure => ({ ok: false, code, params });

export const success = <T>(value: T): Result<T> => ({ ok: true, value });

/**
 * The one way a domain result becomes an HTTP response: its value as JSON with `status` (a null value has no body), or
 * the API error.
 */
export function respond<T>(result: Result<T>, status = 200): Response {
  if (!result.ok) return apiError(result.code, result.params);

  return result.value === null ? new Response(null, { status }) : Response.json(result.value, { status });
}

/** Thrown to end a request with this error from anywhere under a route (`handleError`). */
export const refusal = (code: ApiErrorCode) => new HTTPException(API_ERRORS[code].status, { res: apiError(code) });

/** A part of a request, checked by its schema. Anything else ends the request with `code`. */
export function parse<S extends z.ZodType>(
  schema: S,
  value: unknown,
  code: ApiErrorCode = 'invalid_request',
): z.output<S> {
  const parsed = schema.safeParse(value);

  if (parsed.success) return parsed.data;
  throw refusal(code);
}

export const parseBody = async <S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> =>
  parse(schema, await c.req.json().catch(() => null));

/** The IDs an event is about, by the names the sandbox server's log has for them too, and what else there is to say. */
type LogFields = { chat?: string; run?: string; command?: string; sandbox?: string } & Record<
  string,
  string | number | null | undefined
>;

type LogLevel = 'info' | 'warn' | 'error';

/**
 * Logs one event as one line of JSON, since systemd's journal makes an entry of every line. docs/architecture.md lists
 * the events. No field holds a secret, a header, a query, a body, a command, a file name, a prompt or text from outside.
 */
export function logEvent(event: string, fields: LogFields = {}, level: LogLevel = 'info'): void {
  // oxlint-disable-next-line eslint/no-console -- the server's one log sink.
  console.error(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }));
}

/** Logs that something unexpected was thrown. Only the error's class: a message can carry upstream text or a secret. */
export const logFault = (event: string, error: unknown, fields: LogFields = {}) =>
  logEvent(event, { ...fields, error: error instanceof Error ? error.name : 'unknown' }, 'error');

/** Logs that a service the server asked didn't do it. `status` is its HTTP answer, or 0 when there was none. */
export const logCallFailed = (to: string, fields: LogFields & { status?: number; reason?: string }) =>
  logEvent('Call failed', { to, ...fields }, 'warn');

export function handleError(error: Error): Response {
  if (error instanceof HTTPException) return error.getResponse();
  logFault('Unhandled request error', error);

  return apiError('internal_error');
}
