import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { SessionSummary } from '@cloud-swe/protocol';

import { filtersOf, groupsOf, isWorking, statusOf } from '../src/sidebar/groups.ts';

type Run = SessionSummary['run'];

const RUNS = {
  idle: { kind: 'idle' },
  running: { kind: 'running', runId: 'r' },
  cancelling: { kind: 'cancelling', runId: 'r' },
  completed: { kind: 'completed', runId: 'r' },
  cancelled: { kind: 'cancelled', runId: 'r' },
  waiting: { kind: 'waiting', runId: 'r', for: 'subagents' },
  retrying: { kind: 'retrying', runId: 'r', code: 'overloaded', message: 'Busy', nextAttemptAt: '' },
  failed: { kind: 'failed', runId: 'r', code: 'auth', message: 'No' },
  failedButWaits: { kind: 'failed', runId: 'r', code: 'auth', message: 'No', for: 'command' },
  uncertain: { kind: 'uncertain', runId: 'r', operationId: 'o', reason: 'Lost' },
} as unknown as Record<string, Run>;

const chat = (id: string, run: keyof typeof RUNS, more: object = {}) =>
  ({ id, run: RUNS[run], parentId: null, openRequests: 0, baseRepo: null, ...more }) as unknown as SessionSummary;

const of = (name: string) => ({ baseRepo: { url: `https://github.com/${name}`, name } });

/** Each group (needs the person, the rest, at work) as its chats, with their subagents in brackets. */
const brief = (sessions: SessionSummary[], repo: string | null = null) =>
  Object.values(groupsOf(sessions, repo)).map((families) =>
    families.map(({ chat: { id }, subagents }) => [id, ...subagents.map((one) => `(${one.id})`)].join('')),
  );

test('a chat is at work while something goes on by itself, and needs the person only when it is stuck', () => {
  const atWork = Object.keys(RUNS).filter((kind) => isWorking(chat('x', kind)));
  assert.deepEqual(atWork, ['running', 'cancelling', 'waiting', 'retrying', 'failedButWaits']);

  const all = Object.keys(RUNS).map((kind) => chat(kind, kind));
  assert.deepEqual(brief(all), [['failed', 'uncertain'], ['idle', 'completed', 'cancelled'], atWork]);
});

test('a question comes before the work that goes on beside it', () => {
  const asking = chat('a', 'running', { openRequests: 1 });
  assert.deepEqual(brief([asking]), [['a'], [], []]);
  assert.deepEqual(statusOf(asking), { text: 'Question', tone: 'attention' });
});

test('a subagent shows under its chat while it works or asks, and moves that chat along', () => {
  const parent = chat('p', 'completed');
  const child = (run: string, more = {}) => chat('c', run, { parentId: 'p', ...more });
  assert.deepEqual(brief([parent, child('completed')]), [[], ['p'], []]);
  assert.deepEqual(brief([parent, child('running')]), [[], [], ['p(c)']]);
  assert.deepEqual(brief([parent, child('running'), chat('x', 'failed', { parentId: 'p' })]), [[], [], ['p(c)']]);
  assert.deepEqual(brief([chat('p', 'waiting'), child('running', { openRequests: 1 })]), [['p(c)'], [], []]);
  // A subagent's subagent goes under the first chat too.
  assert.deepEqual(brief([parent, child('waiting'), chat('g', 'running', { parentId: 'c' })]), [[], [], ['p(c)(g)']]);
});

test('a subagent whose chat is settled or gone stands alone, and only while there is something to see', () => {
  const orphan = (run: string) => chat('c', run, { parentId: 'gone' });
  assert.deepEqual(brief([orphan('completed')]), [[], [], []]);
  assert.deepEqual(brief([orphan('running')]), [[], [], ['c']]);
  assert.deepEqual(brief([chat('c', 'completed', { parentId: 'gone', openRequests: 1 })]), [['c'], [], []]);
});

test('the filter keeps one repository, or the chats without one', () => {
  const sessions = [chat('a', 'idle', of('me/a')), chat('b', 'idle', of('me/b')), chat('n', 'idle')];
  assert.deepEqual(brief(sessions, 'https://github.com/me/b'), [[], ['b'], []]);
  assert.deepEqual(brief(sessions, 'none'), [[], ['n'], []]);
  const labels = (chosen: string | null, of = sessions) => filtersOf(of, chosen).map(({ label }) => label);
  assert.deepEqual(labels(null), ['me/a', 'me/b', 'No repository']);
  assert.deepEqual(labels(null, sessions.slice(0, 2)), ['me/a', 'me/b']);
  assert.deepEqual(labels(null, sessions.slice(0, 1)), [], 'one repository is no choice');
  assert.deepEqual(labels('https://github.com/me/old', []), ['me/old'], 'the chosen one stays');
});
