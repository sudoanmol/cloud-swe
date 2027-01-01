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

/** From our own server, which types what it sends: a schema here would triple the page's code. */
export function readAnswer<T>(text: string): T {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
    return JSON.parse(text) as T;
  } catch {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- something else than our server answered.
    return {} as T;
  }
}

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
  if (!response.ok) throw new ApiError(response.status, readAnswer(text));

  return readAnswer(text);
}
