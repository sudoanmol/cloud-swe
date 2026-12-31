import type { createApp } from '../../src/app.ts';

type App = Pick<ReturnType<typeof createApp>, 'routes' | 'fetch'>;

/** What a pattern's parameters are in this path, or undefined when it is another path. */
function match(pattern: string, path: string): Record<string, string> | undefined {
  const segments = path.split('/');
  const wanted = pattern.split('/');
  if (segments.length !== wanted.length) return undefined;
  const params: Record<string, string> = {};

  for (const [index, name] of wanted.entries()) {
    const segment = segments[index] ?? '';
    if (name.startsWith(':')) params[name.slice(1)] = decodeURIComponent(segment);
    else if (name !== segment) return undefined;
  }

  return params;
}

/** Answers a request as `Bun.serve` would, but without a socket, whose time is not the made-up clock's. */
export async function dispatch({ routes, fetch }: App, request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  // A fixed segment wins over a parameter, as in Bun.
  const patterns = Object.keys(routes).toSorted((a, b) => a.split(':').length - b.split(':').length);

  for (const pattern of patterns) {
    const params = match(pattern, pathname);
    const handler = Object.entries(routes[pattern] ?? {}).find(([method]) => method === request.method)?.[1];
    if (params && handler) return handler(Object.assign(request, { params, cookies: new Bun.CookieMap() }));
  }

  return fetch(request);
}
