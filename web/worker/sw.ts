// Opens the app at once, with no signal too. The build writes its files' names in, and its version below them
// (scripts/finish-build.ts), so each build is a new worker.
// - Installing, it keeps the page and every file the page can load, all or nothing, and only then takes over. So the page
//   it answers with can always load its code, however many deploys came since the last visit.
// - The files of the version before stay too, for a page that is still open on it.
// - Everything under /v1/ goes to the server. No answer of the API is ever kept here.

declare const self: ServiceWorkerGlobalScope;
declare const __FILES__: readonly string[];

const FILES = __FILES__;
const CACHE = 'app';
/** Where the names of the files of the version in charge are kept, one a line. */
const LISTED = '/sw-files.txt';

const isPage = (response: Response) => (response.headers.get('Content-Type') ?? '').startsWith('text/html');
const pathOf = (request: Request) => new URL(request.url).pathname;
// Its content's hash is in its name, so one that is held is the same file.
const isHashed = (path: string) => path.startsWith('/assets/');

async function install() {
  const cache = await caches.open(CACHE);
  const held = new Set((await cache.keys()).map(pathOf));

  await Promise.all(
    FILES.filter((path) => !(isHashed(path) && held.has(path))).map(async (path) => {
      const response = await fetch(path, { cache: isHashed(path) ? 'default' : 'reload' });
      if (!response.ok || isPage(response)) throw new Error(`${path}: ${response.status}`);
      await cache.put(path, response);
    }),
  );

  const page = await fetch('/', { cache: 'reload' });
  if (!page.ok || page.redirected || !isPage(page)) throw new Error(`The page: ${page.status}`);
  await cache.put('/', page);
  await self.skipWaiting();
}

async function activate() {
  const cache = await caches.open(CACHE);
  const before = await (await cache.match(LISTED))?.text();
  const wanted = new Set(['/', LISTED, ...FILES, ...(before?.split('\n') ?? [])]);
  const old = (await cache.keys()).filter((request) => !wanted.has(pathOf(request)));
  await Promise.all(old.map((request) => cache.delete(request)));
  await cache.put(LISTED, new Response(FILES.join('\n')));
  await self.clients.claim();
}

const answer = async (key: string, request: Request) =>
  (await caches.match(key, { cacheName: CACHE })) ?? fetch(request);

self.addEventListener('install', (event) => event.waitUntil(install()));
self.addEventListener('activate', (event) => event.waitUntil(activate()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== 'GET' || origin !== self.location.origin || pathname.startsWith('/v1/')) return;

  // A file opened in a tab of its own is a navigation too, but no page of the app.
  if (request.mode === 'navigate') {
    if (!/\.[^/]*$/.test(pathname)) event.respondWith(answer('/', request));
  } else if (isHashed(pathname) || FILES.includes(pathname)) {
    event.respondWith(answer(pathname, request));
  }
});
