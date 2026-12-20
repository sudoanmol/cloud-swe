/**
 * Path: server/test/background-records.test.ts
 * Used by: bun run test.
 * Purpose: A background command's public view for every stored state, the command preview cut, and the byte and line slicing behind output reads.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CommandRecord } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import { StoredBackgroundCommand } from '@cloud-swe/protocol/storage';
import { ShellProgress } from '@cloud-swe/protocol/tools';
import type { z } from 'zod';

import { backgroundCommandView } from '../src/sandbox/background.ts';
import { advance, isOpenRecord, judge, stoppingLimits, watchingLimits } from '../src/sandbox/command-records.ts';
import { outputSlice } from '../src/sandbox/output-slice.ts';

const id = '9e0f1a2b-3c4d-4e5f-8a7b-8c9d0e1f2a3b';
const identity = { workspaceId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', operationId: id };
const output = { output: 'ready', outputBytes: 5 };
const open = { identity, stop: null, heartbeat: 3, lastSeenAt: 1, ...output };
const endedAt = '2026-11-20T10:02:00.000Z';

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
      ...extra,
    }),
  );

test('every stored state has its public state', () => {
  const starting = [null, 'user' as const].map((stop) => view({ ...open, kind: 'prepared', stop }));

  assert.deepEqual(
    starting.map((command) => command.state === 'starting' && command.stopping),
    [false, true],
  );

  const stopping = [null, 'user' as const].map((stop) => view({ ...open, kind: 'running', stop }));

  assert.deepEqual(
    stopping.map((command) => command.state === 'running' && command.stopping),
    [false, true],
  );

  const stopped = view({
    ...output,
    kind: 'exited',
    identity,
    exitCode: 143,
    termination: 'cancelled',
    stoppedBy: 'user',
    endedAt,
  });

  assert.deepEqual(stopped.state === 'exited' && [stopped.termination, stopped.stoppedBy, stopped.endedAt], [
    'stopped',
    'user',
    endedAt,
  ]);

  // Who asked for a stop means nothing for a command that exited by itself first.
  const exited = view({
    ...output,
    kind: 'exited',
    identity,
    exitCode: 0,
    termination: 'exit',
    stoppedBy: null,
    endedAt,
  });

  assert.deepEqual(exited.state === 'exited' && [exited.termination, exited.stoppedBy], ['exit', null]);

  for (const record of [
    { ...output, kind: 'lost', identity, cause: 'silent', reason: 'gone', endedAt },
    { kind: 'not_started', identity, reason: 'gone', endedAt },
  ] as const) {
    const lost = view(record);

    assert.deepEqual(lost.state === 'lost' && [lost.reason, lost.endedAt], ['gone', endedAt]);
  }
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

  const progress = ShellProgress.parse({
    kind: 'running',
    identity,
    output: text,
    outputBytes: 12_001,
    outputNewlines: 0,
    droppedEndsWithNewline: false,
    heartbeat: 4,
  });

  assert.ok(isOpenRecord(record));
  const next = advance(record, progress, 2);
  const saved = 'output' in next ? next.output : '';

  assert.ok(new TextEncoder().encode(saved).length <= 8192);
  assert.match(saved, /^(?:😀)+$/u, 'whole characters only');
});

test('judge enforces production silence and stop limits with a synthetic clock', () => {
  // The limits production uses when no timing binding is set.
  const WATCHING = watchingLimits({});
  const STOPPING = stoppingLimits({});
  const base = 1_000_000;
  const running = CommandRecord.parse({ ...open, kind: 'running', heartbeat: 3, lastSeenAt: base });
  assert.ok(isOpenRecord(running));

  const stale = ShellProgress.parse({
    kind: 'running',
    identity,
    output: 'hi',
    outputBytes: 2,
    outputNewlines: 0,
    droppedEndsWithNewline: false,
    heartbeat: 3,
  });

  const moved = ShellProgress.parse({
    kind: 'running',
    identity,
    output: 'hi',
    outputBytes: 2,
    outputNewlines: 0,
    droppedEndsWithNewline: false,
    heartbeat: 4,
  });

  const exited = ShellProgress.parse({
    kind: 'exited',
    identity,
    output: 'done',
    outputBytes: 4,
    outputNewlines: 0,
    droppedEndsWithNewline: false,
    exitCode: 0,
    termination: 'exit',
  });

  // Production WATCHING: 15_000 ms for both missing and frozen progress.
  assert.deepEqual(judge(running, null, WATCHING, base + 14_999), { kind: 'waiting' });
  assert.deepEqual(judge(running, null, WATCHING, base + 15_000), { kind: 'silent' });
  assert.deepEqual(judge(running, stale, WATCHING, base + 14_999), { kind: 'waiting' });
  assert.deepEqual(judge(running, stale, WATCHING, base + 15_000), { kind: 'silent' });

  // After an outage or pause, reachedAt resets the silence window so an old heartbeat is not immediately silent.
  assert.deepEqual(judge(running, stale, WATCHING, base + 20_000, base + 18_000), { kind: 'waiting' });
  assert.deepEqual(judge(running, stale, WATCHING, base + 33_000, base + 18_000), { kind: 'silent' });

  // A newer heartbeat or exit always advances regardless of elapsed time.
  assert.deepEqual(judge(running, moved, WATCHING, base + 60_000), { kind: 'advanced', progress: moved });
  assert.deepEqual(judge(running, exited, WATCHING, base + 60_000), { kind: 'advanced', progress: exited });

  // Production STOPPING: missing file is silent at once (0 ms); frozen heartbeat waits 5_000 ms.
  assert.deepEqual(judge(running, null, STOPPING, base), { kind: 'silent' });
  assert.deepEqual(judge(running, stale, STOPPING, base + 4_999), { kind: 'waiting' });
  assert.deepEqual(judge(running, stale, STOPPING, base + 5_000), { kind: 'silent' });
});
