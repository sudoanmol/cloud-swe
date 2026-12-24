import assert from 'node:assert/strict';
import test from 'node:test';

import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import type { z } from 'zod';

import { backgroundCommandView, StoredBackgroundCommand } from '../../src/commands/background-store.ts';
import { outputSlice } from '../../src/commands/output-slice.ts';
import {
  CommandRecord,
  isOpenRecord,
  judge,
  stoppingLimits,
  transition,
  watchingLimits,
} from '../../src/commands/state.ts';
import { ShellProgress } from '../../src/commands/supervisor.ts';

const id = '9e0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3b';
const identity = { workspaceId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', operationId: id };
const output = { output: 'ready', outputBytes: 5 };
const open = { identity, stoppedBy: null, heartbeat: 3, lastSeenAt: 1, ...output };
const endedAt = '2026-11-20T10:02:00.000Z';

const progress = (report: object) => ShellProgress.parse({ identity, outputNewlines: 0, ...report });

const view = (record: z.input<typeof CommandRecord>, extra: Partial<z.input<typeof StoredBackgroundCommand>> = {}) =>
  backgroundCommandView(
    StoredBackgroundCommand.parse({
      id,
      command: 'pnpm dev',
      cwd: '/home/user/app',
      conversationId: '1',
      startedAt: '2026-11-20T10:00:00.000Z',
      record,
      checkedAt: '2026-11-20T10:01:00.000Z',
      endedAt: null,
      handedOver: false,
      wakeAt: null,
      reader: null,
      ...extra,
    }),
  );

test('every stored state has its public state', () => {
  assert.equal(view({ ...open, kind: 'prepared' }).state, 'starting');

  const stopping = ([null, 'user'] as const).map((stoppedBy) => view({ ...open, kind: 'running', stoppedBy }));

  assert.deepEqual(
    stopping.map((command) => command.state === 'running' && command.stopping),
    [false, true],
  );

  const stopped = view(
    { ...output, kind: 'exited', identity, exitCode: 143, termination: 'cancelled', stoppedBy: 'user' },
    { endedAt },
  );

  assert.deepEqual(stopped.state === 'exited' && [stopped.termination, stopped.stoppedBy, stopped.endedAt], [
    'stopped',
    'user',
    endedAt,
  ]);

  // Who asked for a stop means nothing for a command that exited by itself first.
  const exited = view(
    { ...output, kind: 'exited', identity, exitCode: 0, termination: 'exit', stoppedBy: 'agent' },
    { endedAt },
  );

  assert.deepEqual(exited.state === 'exited' && [exited.termination, exited.stoppedBy], ['exit', null]);

  const lost = view({ ...output, kind: 'lost', identity, stoppedBy: null, cause: 'silent' }, { endedAt });
  assert.equal(lost.state === 'lost' && lost.endedAt, endedAt);
  assert.match(lost.state === 'lost' ? lost.reason : '', /stopped reporting/);
});

test('a long command is cut to the preview limit without splitting a character', () => {
  const limit = BACKGROUND_LIMITS.commandPreview;
  const long = 'a'.repeat(limit - 2) + '😀' + 'b'.repeat(50);
  const { command } = view({ ...open, kind: 'running' }, { command: long });

  assert.ok(command.length <= limit);
  assert.equal(command, 'a'.repeat(limit - 2) + '…');
  assert.equal(view({ ...open, kind: 'running' }).command, 'pnpm dev');
});

test('output slices by byte offset within the window, on character boundaries', () => {
  // 10 bytes of output so far, of which the window holds the last 6: "défg" is d, é (2 bytes), f, g.
  const window = 'xdéfg';

  assert.deepEqual(outputSlice(window, 10, 0), {
    offset: 4,
    end: 10,
    outputBytes: 10,
    skippedBytes: 4,
    text: 'xdéfg',
  });

  assert.equal(outputSlice(window, 10, 6).text, 'éfg');
  // An offset inside é starts after it.
  assert.deepEqual([outputSlice(window, 10, 7).offset, outputSlice(window, 10, 7).text], [8, 'fg']);
  assert.deepEqual([outputSlice(window, 10, 10).text, outputSlice(window, 10, 99).offset], ['', 10]);

  // A limit stops before a split character, and the end says where to read next.
  const two = { bytes: 2, lines: Number.POSITIVE_INFINITY };
  assert.deepEqual([outputSlice(window, 10, 5, two).text, outputSlice(window, 10, 5, two).end], ['d', 6]);
});

test('an output read stops at its line limit, and the next read starts on the next line', () => {
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index}\n`).join('');
  const limit = { bytes: 1000, lines: 4 };
  const first = outputSlice(lines, lines.length, 0, limit);

  assert.equal(first.text, 'line 0\nline 1\nline 2\nline 3\n');
  assert.equal(first.end, first.text.length, 'the next offset counts only what was returned');
  assert.equal(outputSlice(lines, lines.length, first.end, limit).text, 'line 4\nline 5\nline 6\nline 7\n');

  // The byte limit still applies when it comes first.
  assert.equal(outputSlice(lines, lines.length, 0, { bytes: 9, lines: 4 }).text, 'line 0\nli');

  // Without an offset the read is the newest output that fits: the last lines, whole.
  const newest = outputSlice(lines, lines.length, undefined, limit);
  assert.deepEqual([newest.text, newest.end], ['line 6\nline 7\nline 8\nline 9\n', lines.length]);
  assert.equal(outputSlice(lines + 'tail', lines.length + 4, undefined, limit).text, 'line 7\nline 8\nline 9\ntail');
  assert.equal(outputSlice(lines, lines.length, undefined, { bytes: 9, lines: 4 }).text, '8\nline 9\n');
});

test('a saved tail holds at most 8 KB of UTF-8 and starts on a character boundary', () => {
  // 3,000 emoji are 12,000 bytes but 6,000 UTF-16 code units, so a cut by code units would keep them all.
  const text = 'x' + '😀'.repeat(3000);
  const record = CommandRecord.parse({ ...open, kind: 'running' });
  assert.ok(isOpenRecord(record));
  const reported = progress({ kind: 'running', output: text, outputBytes: 12_001, heartbeat: 4 });
  const { output: saved } = transition(record, { kind: 'reported', progress: reported, at: 2 });

  assert.ok(new TextEncoder().encode(saved).length <= 8192);
  assert.match(saved, /^(?:😀)+$/u, 'whole characters only');
});

test('judge enforces production silence and stop limits with a synthetic clock', () => {
  const WATCHING = watchingLimits({ COMMAND_SILENCE_MS: 15_000 });
  const STOPPING = stoppingLimits({ COMMAND_STOP_MS: 5_000 });
  const base = 1_000_000;
  const running = CommandRecord.parse({ ...open, kind: 'running', heartbeat: 3, lastSeenAt: base });
  assert.ok(isOpenRecord(running));

  const stale = progress({ ...output, kind: 'running', heartbeat: 3 });
  const moved = progress({ ...output, kind: 'running', heartbeat: 4 });
  const exited = progress({ ...output, kind: 'exited', exitCode: 0, termination: 'exit' });

  // Production WATCHING: 15_000 ms for both missing and frozen progress.
  assert.deepEqual(judge(running, null, WATCHING, base + 14_999), { kind: 'waiting' });
  assert.deepEqual(judge(running, null, WATCHING, base + 15_000), { kind: 'silent' });
  assert.deepEqual(judge(running, stale, WATCHING, base + 14_999), { kind: 'waiting' });
  assert.deepEqual(judge(running, stale, WATCHING, base + 15_000), { kind: 'silent' });

  // After an outage or pause, reachedAt resets the silence window so an old heartbeat is not immediately silent.
  assert.deepEqual(judge(running, stale, WATCHING, base + 20_000, base + 18_000), { kind: 'waiting' });
  assert.deepEqual(judge(running, stale, WATCHING, base + 33_000, base + 18_000), { kind: 'silent' });

  // A newer heartbeat or exit always advances regardless of elapsed time.
  assert.deepEqual(judge(running, moved, WATCHING, base + 60_000), {
    kind: 'reported',
    progress: moved,
    at: base + 60_000,
  });
  assert.deepEqual(judge(running, exited, WATCHING, base + 60_000), {
    kind: 'reported',
    progress: exited,
    at: base + 60_000,
  });

  // Production STOPPING: missing file is silent at once (0 ms); frozen heartbeat waits 5_000 ms.
  assert.deepEqual(judge(running, null, STOPPING, base), { kind: 'silent' });
  assert.deepEqual(judge(running, stale, STOPPING, base + 4_999), { kind: 'waiting' });
  assert.deepEqual(judge(running, stale, STOPPING, base + 5_000), { kind: 'silent' });
});

test('a record moves on by one rule, and an end is final', () => {
  const running = CommandRecord.parse({ ...open, kind: 'running' });
  const starting = CommandRecord.parse({ ...open, kind: 'prepared' });
  const exited = { ...output, kind: 'exited', exitCode: 0, termination: 'exit' };
  const report = (told: object) => ({ kind: 'reported', progress: progress(told), at: 9 }) as const;
  const causeOf = (record: CommandRecord) => (record.kind === 'lost' ? record.cause : record.kind);

  assert.equal(causeOf(transition(running, { kind: 'silent' })), 'silent');
  assert.equal(causeOf(transition(starting, { kind: 'silent' })), 'unconfirmed');
  assert.equal(causeOf(transition(running, { kind: 'sandbox_deleted' })), 'sandbox_deleted');

  // The first to ask for a stop is the one who stopped it, and what becomes of it doesn't change that.
  const stopping = transition(transition(running, { kind: 'stop_asked', by: 'user' }), {
    kind: 'stop_asked',
    by: 'agent',
  });
  const uncertain = transition(stopping, { kind: 'unresolved' });
  assert.deepEqual([uncertain.kind, uncertain.stoppedBy], ['uncertain', 'user']);
  const ended = transition(uncertain, report(exited));
  assert.deepEqual([ended.kind, ended.stoppedBy], ['exited', 'user']);

  // An older look changes nothing, and nothing changes an ended command.
  assert.equal(transition(running, report({ ...output, kind: 'running', heartbeat: 2 })), running);
  for (const event of [{ kind: 'silent' }, { kind: 'sandbox_deleted' }, { kind: 'unresolved' }] as const)
    assert.equal(transition(ended, event), ended);
});
