import assert from 'node:assert/strict';
import test from 'node:test';

import { currentModels } from '../../src/account/current-models.ts';

/** Models with what a million tokens of their answers cost. */
const priced = (prices: Record<string, number>) =>
  Object.entries(prices).map(([id, output]) => ({ id, cost: { input: 0, output, cacheRead: 0, cacheWrite: 0 } }));

const current = (prices: Record<string, number>) => currentModels(priced(prices)).map(({ id }) => id);

// As the providers listed them on 2026-12-30.
test('the newest model of each kind stays, in the order of the list', () => {
  assert.deepEqual(
    current({
      'claude-sonnet-5-6': 10,
      'claude-opus-5-6': 20,
      'claude-fable-5-2': 40,
      'claude-haiku-5-5': 0.5,
      'claude-opus-5-5': 20,
      'claude-opus-5': 25,
      'claude-opus-4-8': 25,
      'claude-opus-4-5-20251101': 25,
      'claude-haiku-4-5-20251001': 5,
    }),
    ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2', 'claude-haiku-5-5'],
  );
});

test('an older generation goes, also the kinds that the newest one no longer has', () => {
  assert.deepEqual(
    current({ 'gpt-6-luna': 0.5, 'gpt-6.2-sol': 10, 'gpt-6.1-sol': 10, 'gpt-5.5-pro': 180, 'gpt-5.4-nano': 1.25 }),
    ['gpt-6-luna', 'gpt-6.2-sol'],
  );
  assert.deepEqual(current({ 'gemini-helium': 7.5, 'gemini-4-neon': 15, 'gemini-robotics-er-2-preview': 10 }), [
    'gemini-helium',
    'gemini-4-neon',
  ]);
});

test('each maker has a newest generation of its own', () => {
  assert.deepEqual(
    current({ 'gpt-6-luna': 0.5, 'grok-4.7': 6, 'minimax-m4': 3.1, 'minimax-m3': 1.2, 'qwen4-max': 4.5 }),
    ['gpt-6-luna', 'grok-4.7', 'minimax-m4', 'qwen4-max'],
  );
});

test('special editions, second names and free models go, but not a cheaper or a newer sibling', () => {
  assert.deepEqual(
    current({
      'gpt-6-luna': 0.5,
      'gpt-6-luna-healthcare': 0.5,
      'chat-latest': 30,
      'deepseek-v4.1-flash-ultra-fast': 4.8,
      'deepseek-v4.1-flash': 0.48,
      'beam-contributor': 0,
      'glm-5.4': 4.4,
      'glm-5.3-flash': 0.5,
      'kimi-k3.1-pro': 20,
      'kimi-k3': 15,
    }),
    ['gpt-6-luna', 'deepseek-v4.1-flash', 'glm-5.4', 'glm-5.3-flash', 'kimi-k3.1-pro', 'kimi-k3'],
  );
});
