import type { ApiErrorCode } from '@cloud-swe/protocol';

import { parsed } from './parsed.ts';

type Refusal = { error: { code: ApiErrorCode; message: string } };

/** What the server refused, in words for the person. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | undefined;

  constructor(status: number, refusal: Partial<Refusal> | undefined) {
    super(refusal?.error?.message ?? 'The server didn’t answer as it should. Try again.');
    this.status = status;
    this.code = refusal?.error?.code;
  }
}

/**
 * What the server says when it doesn't know what it did, or not for this request: who is missing may have sent it before.
 * A stop that it can't confirm is saved, and it goes on trying.
 */
const NO_WORD: readonly (ApiErrorCode | undefined)[] = [
  undefined,
  'internal_error',
  'unauthorized',
  'cancel_unconfirmed',
];

/** Whether the server failed at it. */
export const isFault = (error: unknown) => error instanceof ApiError && error.code === 'internal_error';

/**
 * Whether the server said no, and so did nothing. After anything else nobody knows whether it did: no answer came, or one
 * of something between here and the server, or one that broke off.
 */
export const isRefusal = (error: unknown): error is ApiError =>
  error instanceof ApiError && !NO_WORD.includes(error.code);

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One request to our own server. A file goes with `sendFile`. */
export async function api<T = unknown>(method: Method, path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/v1${path}`, {
    method,
    signal,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(() => {
    throw new Error('The server can’t be reached. Nothing was lost: try again.');
  });

  const text = await response.text().catch(() => '');
  if (!response.ok) throw new ApiError(response.status, parsed(text));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it has no body, and nobody asks for one.
  if (response.status === 204) return undefined as T;
  const answer = parsed<T>(text);
  if (answer === undefined) throw new Error('The server’s answer broke off. Try again.');

  return answer;
}
