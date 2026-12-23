import type { ApiErrorCode } from '@cloud-swe/protocol';

type Reason = 'configuration' | 'unavailable' | 'invalid_response' | 'uncertain' | 'expired' | 'refused';

/** Why a call to the sandboxes' provider failed. */
export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  readonly reason: Reason;

  constructor(reason: Reason) {
    super(`Sandbox call failed: ${reason}`);
    this.reason = reason;
  }
}

/**
 * Whether an HTTP status means the service rejected a request before acting on it, so nothing exists afterwards.
 * 408 and 409 can follow a request that did start (a timeout; an idempotency conflict), so they are not refusals.
 */
export const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 409;

export const WORKSPACE_API_ERROR = {
  configuration: 'sandbox_not_configured',
  unavailable: 'sandbox_unreachable',
  invalid_response: 'sandbox_unreachable',
  uncertain: 'sandbox_creation_unconfirmed',
  expired: 'sandbox_creation_unconfirmed',
  refused: 'sandbox_refused',
} satisfies Record<Reason, ApiErrorCode>;
