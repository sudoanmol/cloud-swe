import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { webApp } from '../src/web-app.ts';

test('the web app is served with its page at every address, and never in place of a missing file', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'cloud-swe-web-'));

  try {
    await mkdir(join(folder, 'assets'));
    await writeFile(join(folder, 'index.html'), '<!doctype html>');
    await writeFile(join(folder, 'manifest.webmanifest'), '{}');
    await writeFile(join(folder, 'assets/index-abc.js'), 'let a');
    await writeFile(join(folder, 'assets/index-abc.js.br'), 'small');
    const answer = webApp(folder);
    const get = (path: string, init?: RequestInit) => answer(new Request(`https://cloud-swe.test${path}`, init));

    for (const path of ['/', '/chat/some-id', '/v1']) {
      const page = get(path);
      assert.equal(await page?.text(), '<!doctype html>', path);
      assert.equal(page?.headers.get('Cache-Control'), 'no-cache');
      assert.match(page?.headers.get('Content-Security-Policy') ?? '', /script-src 'self' 'wasm-unsafe-eval';/);
      // What an agent made is shown in a frame, and can't show the app in one.
      assert.match(page?.headers.get('Content-Security-Policy') ?? '', /frame-src 'self';.*frame-ancestors 'none'/);
    }

    assert.equal(get('/manifest.webmanifest')?.headers.get('Content-Type'), 'application/manifest+json');
    const plain = get('/assets/index-abc.js');
    assert.equal(await plain?.text(), 'let a');
    assert.match(plain?.headers.get('Content-Type') ?? '', /^text\/javascript/);
    const packed = get('/assets/index-abc.js', { headers: { 'Accept-Encoding': 'gzip, br' } });
    assert.deepEqual([packed?.headers.get('Content-Encoding'), await packed?.text()], ['br', 'small']);
    assert.match(packed?.headers.get('Cache-Control') ?? '', /immutable/);
    const known = { headers: { 'If-None-Match': get('/')?.headers.get('ETag') ?? '' } };
    assert.equal(get('/', known)?.status, 304);

    for (const path of ['/assets/index-old.js', '/assets/index-abc.js.br', '/../package.json', '/v1/nothing'])
      assert.equal(get(path), undefined, path);
    assert.equal(get('/', { method: 'POST' }), undefined);
    assert.equal(webApp(join(folder, 'missing'))(new Request('https://cloud-swe.test/')), undefined);
  } finally {
    await rm(folder, { recursive: true });
  }
});
