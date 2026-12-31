import type { ApiErrorCode } from '@cloud-swe/protocol';

type Refusal = { error: { code: ApiErrorCode; message: string } };

/** What the server refused, in words for the person. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | undefined;

  constructor(status: number, refusal: Partial<Refusal>) {
    super(refusal.error?.message ?? 'The server didn’t answer as it should. Try again.');
    this.status = status;
    this.code = refusal.error?.code;
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One request to our own server, which checks what it answers: a schema here would triple the page's code. */
export async function api<T = unknown>(method: Method, path: string, body?: object): Promise<T> {
  const isBytes = body instanceof Blob;

  const response = await fetch(`/v1${path}`, {
    method,
    ...(body && {
      headers: { 'Content-Type': isBytes ? body.type : 'application/json' },
      body: isBytes ? body : JSON.stringify(body),
    }),
  }).catch(() => {
    throw new Error('The server can’t be reached. Nothing was lost: try again.');
  });

  const answer: unknown = response.status === 204 ? undefined : await response.json().catch(() => ({}));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- from our own server, which types what it sends.
  if (!response.ok) throw new ApiError(response.status, answer as Partial<Refusal>);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
  return answer as T;
}
