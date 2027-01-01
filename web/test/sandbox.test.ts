import { expect, test } from 'bun:test';

import { sandboxOf } from '../src/chat/sandbox.ts';

const at = '2026-12-31T10:00:00.000Z';
const now = Date.parse(at);

test('a sandbox that waits says what for, and when it is tried again', () => {
  const wait = { for: 'machine', since: at } as const;

  expect(sandboxOf({ state: 'waiting', wait }, now).about).toBe('The provider has no machine free.');
  expect(sandboxOf({ state: 'waiting', wait: { ...wait, nextTryAt: at } }, now).about).toMatch(
    /^The provider has no machine free\. Next try at .*\d:\d\d.*\.$/,
  );
  expect(sandboxOf({ state: 'waiting' }, now).about).toBe('It can’t start yet.');
});

test('an awake sandbox says when it falls asleep, if that is known', () => {
  const about = (minutes?: number) => {
    const sleepsAt = minutes === undefined ? undefined : new Date(now + minutes * 60_000).toISOString();

    return sandboxOf({ state: 'running', sleepsAt }, now).about;
  };

  expect(about()).toBe('It falls asleep by itself when nothing needs it.');
  expect(about(14.5)).toMatch(/^It falls asleep in 14 minutes, at .*\d:\d\d.*, unless something needs it\.$/);
  expect(about(1)).toMatch(/^It falls asleep in a minute, at /);
  expect(about(120)).toMatch(/^It falls asleep in 2 hours, at /);
  expect(about(0.5)).toBe('It falls asleep any moment now.');
});
