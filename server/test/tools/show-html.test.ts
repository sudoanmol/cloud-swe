import assert from 'node:assert/strict';
import test from 'node:test';

import { ShownPage } from '@cloud-swe/protocol/pages';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { call, refusal } from '../support/rig.ts';

test('an agent shows a page, from its words or from a file, and it is locked up wherever it is opened', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();

  /** The address of the page that the newest call made. */
  const shown = async () => {
    const { entries } = await rig.history(id);
    const made = entries.findLast((entry) => entry.kind === 'tool' && entry.name === 'show_html');
    assert.ok(made?.kind === 'tool' && made.outcome.kind === 'succeeded', JSON.stringify(made));

    return `/v1/sessions/${id}/pages/${ShownPage.parse(made.details).pageId}`;
  };

  await rig.run(id, 'Show me', call('show_html', { title: 'Sales', html: '<h1>Übersicht</h1>' }));
  const first = await shown();
  const page = await rig.api(first);
  assert.match(page.headers.get('Content-Type') ?? '', /^text\/html/);
  const policy = page.headers.get('Content-Security-Policy') ?? '';
  // Without `allow-same-origin` it has no cookie, no storage and no way to the API.
  assert.match(policy, /^sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox;/);
  assert.match(policy, /default-src 'none'/);
  assert.doesNotMatch(policy, /connect-src|form-action|'self' /);
  assert.match(await page.text(), /^<!doctype html>.*--text.*<h1>Übersicht<\/h1>$/s);

  await rig.run(id, 'From a file', rig.bash('printf "<p>made by a script" > /tmp/page.html'));
  await rig.run(id, 'Show it', call('show_html', { title: 'Made', path: '/tmp/page.html' }));
  assert.match(await (await rig.api(await shown())).text(), /<p>made by a script$/);
  assert.notEqual(await shown(), first, 'each call has a page of its own');

  const wrong: Record<string, string>[] = [
    {},
    { html: 'a', path: 'b' },
    { html: ' ' },
    { html: 'a'.repeat(2 * 1024 * 1024 + 1) },
  ];

  for (const args of wrong) {
    await rig.run(id, 'Wrongly', call('show_html', { title: 'Wrong', ...args }));
    assert.equal(rig.lastResult()?.isError, true, Object.keys(args).join());
  }

  await rig.restart();
  assert.equal((await rig.api(first)).status, 200, 'it stays as long as the chat');
  const missing = first.replace(/[^/]+$/, crypto.randomUUID());
  assert.deepEqual(await refusal(await rig.api(missing)), { status: 404, code: 'not_found' });
  assert.equal((await fetch(new URL(first, rig.base()))).status, 401);
  await rig.remove(id);
  assert.equal((await rig.api(first)).status, 404);
});
