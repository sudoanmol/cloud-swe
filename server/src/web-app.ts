// Answers with the built web app (web/), from memory: a release's files never change.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type File = {
  bytes: Uint8Array<ArrayBuffer>;
  brotli: Uint8Array<ArrayBuffer> | undefined;
  headers: Record<string, string>;
};

/**
 * The page runs only the code and style sheets of its own build, and no other site can show it in a frame. Two things are
 * let in for the code and the changes it shows: compiled grammars, and colours on an element itself, which can't load or
 * run anything. A frame shows what an agent made (tools/show-html.ts).
 */
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** A file whose name has its content's hash in it never changes. The others are asked about each time. */
const cachingOf = (name: string) => (name.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');

function read(folder: string, name: string): File {
  const path = join(folder, name);
  const bytes = new Uint8Array(readFileSync(path));

  return {
    bytes,
    // Compressed by the build, as far as Brotli goes. Tailscale compresses nothing.
    brotli: existsSync(`${path}.br`) ? new Uint8Array(readFileSync(`${path}.br`)) : undefined,
    headers: {
      'Content-Type': name.endsWith('.webmanifest') ? 'application/manifest+json' : Bun.file(path).type,
      'Cache-Control': cachingOf(name),
      ETag: `W/"${createHash('sha256').update(bytes).digest('base64url').slice(0, 22)}"`,
      Vary: 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      ...(name.endsWith('.html') && { 'Content-Security-Policy': PAGE_POLICY }),
    },
  };
}

/** Answers for the files in `folder`, and with the page for every address of the app. Undefined for all else. */
export function webApp(folder: string): (request: Request) => Response | undefined {
  const names = existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }) : [];

  const files = new Map(
    names
      .filter((entry) => entry.isFile() && !entry.name.endsWith('.br'))
      .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1))
      .map((name) => [`/${name}`, read(folder, name)]),
  );

  return (request) => {
    const { pathname } = new URL(request.url);
    if (!['GET', 'HEAD'].includes(request.method) || pathname.startsWith('/v1/')) return undefined;
    // A name with a dot is a file's. One that is gone is never answered with the page, which would be kept in its place.
    const file = files.get(/\.[^/]*$/.test(pathname) ? pathname : '/index.html');
    if (!file) return undefined;
    const headers = new Headers(file.headers);

    if (request.headers.get('If-None-Match') === headers.get('ETag'))
      return new Response(null, { status: 304, headers });
    const takesBrotli = /\bbr\b/.test(request.headers.get('Accept-Encoding') ?? '');
    if (!file.brotli || !takesBrotli) return new Response(file.bytes, { headers });
    headers.set('Content-Encoding', 'br');

    return new Response(file.brotli, { headers });
  };
}
