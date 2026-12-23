/** Loaded before `src/index.ts` in a process of its own: every request it makes goes to the test that started it. */

const network = globalThis.fetch;

const forwarded = (input: string | URL | Request, init?: RequestInit) => {
  const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
  const headers = new Headers(request.headers);
  headers.set('x-from', String(process.pid));
  headers.set('x-to', request.url);

  return network(process.env.TEST_INTERNET ?? '', {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
  });
};

globalThis.fetch = Object.assign(forwarded, { preconnect: network.preconnect });
