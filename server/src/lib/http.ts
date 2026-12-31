// What every route is made of: the table of routes Bun.serve takes, a request's query and body, and the wrapper that
// logs, checks the sign-in and turns what was thrown into an API error.

import type { BunRequest } from 'bun';
import type { z } from 'zod';

import { apiError, handleError, logEvent, parse, refusal } from './errors.ts';

/** The largest JSON body. An image has a limit of its own (images/upload-routes.ts). */
const JSON_LIMIT = 128 * 1024;
const SLOW_MS = 1000;

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** A request as a route gets it. */
export type Incoming = Request & Pick<BunRequest, 'params' | 'cookies'>;
export type Handler = (request: Incoming) => Response | Promise<Response>;
/** Handlers by path, in Bun's own patterns, and by method. Bun prefers a fixed segment to a parameter. */
export type Routes = Record<string, Partial<Record<Method, Handler>>>;

export const queryOf = (request: Request) => Object.fromEntries(new URL(request.url).searchParams);

/** The body, or the refusal `tooLarge` past `limit`: before reading when Content-Length says so, or on the way there. */
export async function readBody(
  request: Request,
  limit: number,
  tooLarge: 'request_too_large' | 'attachment_too_large',
): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get('Content-Length')) > limit) throw refusal(tooLarge);
  const chunks: Uint8Array[] = [];
  const body: AsyncIterable<Uint8Array> | null = request.body;
  let size = 0;

  try {
    for await (const chunk of body ?? []) {
      size += chunk.byteLength;
      if (size > limit) break;
      chunks.push(chunk);
    }
  } catch {
    // The client went away in the middle of it.
    throw refusal('invalid_request');
  }

  if (size > limit) throw refusal(tooLarge);

  return new Uint8Array(Buffer.concat(chunks));
}

/** The body as JSON, or null when it isn't any. */
export async function readJson(request: Request): Promise<unknown> {
  const bytes = await readBody(request, JSON_LIMIT, 'request_too_large');

  return new Response(bytes).json().catch(() => null);
}

export const parseBody = async <S extends z.ZodType>(request: Request, schema: S): Promise<z.output<S>> =>
  parse(schema, await readJson(request));

/** Logs a request that failed or was slow, by its route's pattern: its path may name a file, and its query a search. */
function logRequest(route: string, request: Request, chat: string | undefined, status: number, ms: number) {
  if (status < 400 && ms <= SLOW_MS) return;
  const event = status < 400 ? 'Request slow' : 'Request failed';
  logEvent(event, { chat, method: request.method, route, status, ms }, status >= 500 ? 'error' : 'info');
}

/** A handler as Bun calls it. An answer that says nothing of caching is not kept. */
export const answering =
  <R extends Request>(route: string, handler: (request: R) => Response | Promise<Response>, chatOf = chatIn) =>
  async (request: R): Promise<Response> => {
    const since = Date.now();
    let response: Response;

    try {
      response = await handler(request);
    } catch (error) {
      response = handleError(error);
    }

    if (!response.headers.has('Cache-Control')) response.headers.set('Cache-Control', 'no-store');
    logRequest(route, request, chatOf(request), response.status, Date.now() - since);

    return response;
  };

const chatIn = (request: Request & { params?: Record<string, string> }) => request.params?.sessionId;

/** The routes with every handler wrapped. `admit` runs first, and its answer, if it has one, is the answer. */
export function served(routes: Routes, admit: (request: Request) => Response | undefined = () => undefined): Routes {
  return Object.fromEntries(
    Object.entries(routes).map(([path, methods]) => [
      path,
      Object.fromEntries(
        Object.entries(methods).map(([method, handler]) => [
          method,
          answering(path, (request: Incoming) => admit(request) ?? handler(request)),
        ]),
      ),
    ]),
  );
}

/** For a path that has no route. */
export const notFound = () => apiError('not_found');
