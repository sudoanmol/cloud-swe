import type { ApiErrorCode } from '@cloud-swe/protocol';

import { renderMessage, type Result } from '../lib/errors.ts';

/**
 * Why a sandbox can't start now: our own server has no memory for it, or a provider in the cloud has no machine,
 * allows no more starts for now, or has too many at once. Nothing was made or woken, so asking again is safe.
 */
const SHORTAGES = ['no_memory', 'no_machine', 'no_starts', 'too_many'] as const;

export type Shortage = (typeof SHORTAGES)[number];

type Reason =
  | 'configuration'
  | 'unavailable'
  | 'invalid_response'
  /** There may be a sandbox now, or more than one. */
  | 'uncertain'
  | 'expired'
  | 'refused'
  /** The sandbox may hold logins of the account's owner, so it is not used. */
  | 'has_logins'
  | Shortage;

/** Why a call to the sandboxes' provider failed. */
export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  readonly reason: Reason;
  /** The provider's HTTP answer, for the log. */
  readonly status: number | undefined;
  /** With a shortage, how long the provider says to wait before it is asked again, if it says so. */
  readonly retryAfterMs: number | undefined;

  constructor(reason: Reason, status?: number, retryAfterMs?: number) {
    super(`Sandbox call failed: ${reason}`);
    this.reason = reason;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Whether an HTTP status means the service rejected a request before acting on it, so nothing exists afterwards.
 * 408 and 409 can follow a request that did start (a timeout; an idempotency conflict), so they are not refusals.
 */
export const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 409;

export const isShortage = (reason: unknown): reason is Shortage => SHORTAGES.some((shortage) => shortage === reason);

/** Whether a failed create certainly made nothing. After any other failure there may be a sandbox. */
export const madeNothing = ({ reason }: WorkspaceError) =>
  reason === 'refused' || reason === 'configuration' || isShortage(reason);

/** Whether a sandbox that has its start may still come up, though the wait for it ended with this. */
export const isOwnTrouble = ({ reason }: WorkspaceError) =>
  reason === 'unavailable' || reason === 'invalid_response' || isShortage(reason);

export const WORKSPACE_API_ERROR = {
  configuration: 'sandbox_not_configured',
  unavailable: 'sandbox_unreachable',
  invalid_response: 'sandbox_unreachable',
  uncertain: 'sandbox_creation_unconfirmed',
  expired: 'sandbox_creation_unconfirmed',
  refused: 'sandbox_refused',
  has_logins: 'sandbox_refused',
  no_memory: 'sandbox_no_memory',
  no_machine: 'sandbox_no_machine',
  no_starts: 'sandbox_no_starts',
  too_many: 'sandbox_too_many',
} satisfies Record<Reason, ApiErrorCode>;

/** The shortage that an error code tells of, if it does. */
export const shortageOf = (code: ApiErrorCode) => SHORTAGES.find((shortage) => WORKSPACE_API_ERROR[shortage] === code);

/** Why a sandbox can't run: the provider has no room, it is gone for good, the provider won't start it,
 * nobody answered, or it has its start and can't be used yet. */
export type Refusal = Shortage | 'expired' | 'refused' | 'unavailable' | 'not_ready';

/** Why one that could not be made can't run. */
export function refusalOf(code: ApiErrorCode): Refusal {
  if (code === 'sandbox_refused') return 'refused';
  if (code === 'sandbox_not_ready') return 'not_ready';

  return shortageOf(code) ?? 'unavailable';
}

/** What a failed call to the provider means for a sandbox that was to run. */
export function refusedBy({ reason }: WorkspaceError): Refusal {
  if (reason === 'expired' || reason === 'unavailable' || isShortage(reason)) return reason;

  return reason === 'invalid_response' ? 'unavailable' : 'refused';
}

export const RESUME_REFUSED = {
  expired: 'The session workspace was deleted or its saved disk expired',
  refused: 'The session workspace is stopped, and the sandbox service refused to resume it',
  unavailable: 'The session workspace is stopped and could not be resumed; try again',
  not_ready: 'The session workspace was resumed but is not ready yet; try again',
} as const;

export function resumeRefused(refused: Refusal): string {
  if (isShortage(refused))
    return `The session workspace is stopped, and it could not be resumed. ${renderMessage(WORKSPACE_API_ERROR[refused])}`;

  return RESUME_REFUSED[refused];
}

/** Whether waiting in line for room may still wake a sandbox that was refused, or make one. */
export function notWoken(refused: Refusal | undefined) {
  if (refused === 'not_ready') return 'uncertain' as const;

  return refused === 'unavailable' || isShortage(refused) ? refused : undefined;
}

export function notMade(made: Result<unknown>) {
  if (made.ok) return undefined;
  if (made.code === 'sandbox_creation_unconfirmed' || made.code === 'sandbox_not_ready') return 'uncertain' as const;

  return made.code === 'sandbox_unreachable' ? ('unavailable' as const) : shortageOf(made.code);
}
