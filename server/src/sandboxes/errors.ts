import type { ApiErrorCode } from '@cloud-swe/protocol';

type Reason =
  | 'configuration'
  | 'unavailable'
  | 'invalid_response'
  | 'uncertain'
  | 'expired'
  | 'refused'
  /** The sandbox may hold logins of the account's owner, so it is not used. */
  | 'has_logins'
  /** Our own server has no memory for the sandbox now. Nothing was made or woken, so asking again is safe. */
  | 'no_room';

/** Why a call to the sandboxes' provider failed. */
export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  readonly reason: Reason;
  /** The provider's HTTP answer, for the log. */
  readonly status: number | undefined;

  constructor(reason: Reason, status?: number) {
    super(`Sandbox call failed: ${reason}`);
    this.reason = reason;
    this.status = status;
  }
}

/**
 * Whether an HTTP status means the service rejected a request before acting on it, so nothing exists afterwards.
 * 408 and 409 can follow a request that did start (a timeout; an idempotency conflict), so they are not refusals.
 */
export const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 409;

/** Whether a failed create certainly made nothing. After any other failure there may be a sandbox. */
export const madeNothing = (error: unknown) =>
  error instanceof WorkspaceError && ['refused', 'configuration', 'no_room'].includes(error.reason);

export const WORKSPACE_API_ERROR = {
  configuration: 'sandbox_not_configured',
  unavailable: 'sandbox_unreachable',
  invalid_response: 'sandbox_unreachable',
  uncertain: 'sandbox_creation_unconfirmed',
  expired: 'sandbox_creation_unconfirmed',
  refused: 'sandbox_refused',
  has_logins: 'sandbox_refused',
  no_room: 'sandbox_no_room',
} satisfies Record<Reason, ApiErrorCode>;
