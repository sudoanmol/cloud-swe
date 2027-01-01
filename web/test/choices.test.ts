import { test } from 'bun:test';
import assert from 'node:assert/strict';

import './browser.ts';
import type { Provider } from '../src/data/queries.ts';

const { keyIsMissing, pickModel } = await import('../src/composer/choices.ts');

const providers: Provider[] = [
  { provider: 'openai', configured: false, models: [] },
  {
    provider: 'anthropic',
    configured: true,
    models: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', efforts: ['low', 'high'] }],
  },
];

test('who never chose a model gets the first that is offered, and who did keeps it whatever the lists say', () => {
  assert.equal(pickModel(providers, null)?.id, 'claude-opus-5-6');
  assert.equal(pickModel(undefined, null), undefined);

  const offered = { provider: 'anthropic', id: 'claude-opus-5-6' };
  const replaced = { provider: 'anthropic', id: 'claude-opus-5-5' };
  const unpaid = { provider: 'openai', id: 'gpt-6.2-sol' };
  assert.equal(pickModel(providers, offered)?.name, 'Claude Opus 5.6');
  for (const chosen of [offered, replaced, unpaid]) assert.partialDeepStrictEqual(pickModel(undefined, chosen), chosen);
  for (const chosen of [replaced, unpaid])
    assert.deepEqual(pickModel(providers, chosen), { ...chosen, name: chosen.id });

  assert.deepEqual(
    [offered, replaced, unpaid].map((chosen) => keyIsMissing(providers, chosen)),
    [false, false, true],
  );
  // Not known is not missing.
  assert.equal(keyIsMissing(undefined, unpaid), false);
});
