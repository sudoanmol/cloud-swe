/**
 * Path: server/src/sandbox/runner.ts
 * Used by: server/src/sandbox/{background,command-records,commands}.ts, server/src/tools/background.ts.
 * Purpose: Builds the Node supervisor that runs inside the sandbox and writes heartbeat, output and exit progress to a file, and reads that progress the way Pi's shell contract wants it: new output, skipped output and the spill file.
 */

import type { CommandRecord } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import type { ShellInput, ShellProgress } from '@cloud-swe/protocol/tools';
import type { ShellOutputSkip, ShellOutputWindow, ShellSpillOptions } from '@earendil-works/pi-durable/env';

import { quote } from '../shell.ts';
import { tempPath } from './remote.ts';

// The spill log's cap, after which it ends with a line saying so.
const LOG_BYTES = 100_000_000;

export function commandPrefix(identity: CommandRecord['identity']): string {
  return tempPath(identity.workspaceId, identity.operationId);
}

// A per-invocation supervisor, not a daemon. The exclusive claim forbids duplicate shell execution.
// Cancellation addresses this UUID's marker, never a stale PID recovered across a restart.
const supervisor = String.raw`
const fs = await import('node:fs');
const os = await import('node:os');
const { spawn } = await import('node:child_process');
const { identity, command, cwd, timeoutSeconds, prefix, envPath } = JSON.parse(process.argv[1]);
// The environment's values as of this start; a command already running keeps the ones it started with.
let vars = {};
if (envPath) { try { vars = JSON.parse(fs.readFileSync(envPath, 'utf8')); } catch {} }
try { fs.mkdirSync(prefix + '.lock', { mode: 0o700 }); }
catch { process.exit(1); }
let output = '', outputBytes = 0, outputNewlines = 0, droppedEndsWithNewline = false;
let heartbeat = 0, finished = false, termination = 'exit', killer, logFull = false;
const save = (extra) => {
  fs.writeFileSync(prefix + '.next', JSON.stringify({
    identity, output, outputBytes, outputNewlines, droppedEndsWithNewline, ...extra
  }), { mode: 0o600 });
  fs.renameSync(prefix + '.next', prefix + '.json');
};
const log = (text) => {
  try { fs.appendFileSync(prefix + '.log', text, { mode: 0o600 }); } catch {}
};
const append = (chunk) => {
  outputBytes += Buffer.byteLength(chunk);
  outputNewlines += chunk.split('\n').length - 1;
  // The spill log is best effort: a noisy command must not fill the disk or kill its supervisor. It says where it stops.
  if (outputBytes <= ${LOG_BYTES}) log(chunk);
  else if (!logFull) { logFull = true; log('\n[output truncated at 100 MB]\n'); }
  const bytes = Buffer.from(output + chunk);
  let start = Math.max(0, bytes.length - ${BACKGROUND_LIMITS.liveBytes});
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  if (start > 0) droppedEndsWithNewline = bytes[start - 1] === 10;
  output = bytes.subarray(start).toString();
};
save({ kind: 'running', heartbeat });
if (fs.existsSync(prefix + '.cancel')) {
  save({ kind: 'exited', exitCode: 130, termination: 'cancelled' });
  process.exit(0);
}
const child = spawn('bash', ['-lc', command], {
  detached: true, cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...vars }
});
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', append);
child.stderr.on('data', append);
const signal = (name) => {
  try { process.kill(-child.pid, name); } catch {}
};
const stop = (reason) => {
  if (finished || termination !== 'exit') return;
  termination = reason;
  signal('SIGTERM');
  killer = setTimeout(() => signal('SIGKILL'), 2000);
};
// No timeout unless the model asked for one; the heartbeat, not a clock, tells the server a command died.
const timer = timeoutSeconds === undefined ? undefined : setTimeout(() => stop('timeout'), timeoutSeconds * 1000);
const tick = setInterval(() => {
  if (fs.existsSync(prefix + '.cancel')) stop('cancelled');
  save({ kind: 'running', heartbeat: ++heartbeat });
}, 200);
// A shell killed by a signal reports it the way bash does: 128 plus the signal's number.
const exitCode = (code, signal) => code ?? 128 + (os.constants.signals[signal] ?? 0);
const finish = (code, signal) => {
  if (finished) return;
  finished = true;
  clearInterval(tick);
  clearTimeout(timer);
  clearTimeout(killer);
  save({ kind: 'exited', exitCode: exitCode(code, signal), termination });
  process.exit(0);
};
child.on('error', () => append('Unable to start shell'));
// A background process can hold stdout open forever, so the shell's exit decides, after a moment to drain output.
child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 1000));
child.on('close', (code, signal) => finish(code, signal));
process.on('SIGTERM', () => stop('cancelled'));
process.on('SIGINT', () => stop('cancelled'));
`;

/** `envPath` is the session's env file (sandbox/egress.ts); its values join the command's environment. */
export function supervisorCommand(identity: CommandRecord['identity'], input: ShellInput, envPath?: string): string {
  const intent = { identity, ...input, prefix: commandPrefix(identity), envPath };

  return 'node --input-type=module -e ' + quote(supervisor) + ' ' + quote(JSON.stringify(intent));
}

// Pi's bash always passes its spill thresholds; these are the same values, for a caller that passes none.
const SPILL: ShellSpillOptions = { afterBytes: 51_200, afterLines: 2_000 };

const newlines = (text: string) => text.split('\n').length - 1;

/** Whether the output went past either spill threshold, counting a last line without a newline as a line. */
export function spilled(progress: ShellProgress, spill: ShellSpillOptions = SPILL): boolean {
  const lines = progress.outputNewlines + (progress.output !== '' && !progress.output.endsWith('\n') ? 1 : 0);

  return progress.outputBytes > spill.afterBytes || lines > spill.afterLines;
}

type Chunk = { text: string; skipped?: ShellOutputSkip };

/**
 * The output between the last delivery (`seen`) and this progress. When more arrived than the supervisor keeps, the
 * omission goes to Pi as `skipped`, which it allows only with a `window` and before a chunk larger than that window.
 * Otherwise the chunk is the part that is kept, and `lost` says some went undelivered.
 */
export function outputChunk(
  progress: ShellProgress,
  seen: { bytes: number; newlines: number },
  window: ShellOutputWindow | undefined,
): Chunk & { lost: boolean } {
  const bytes = new TextEncoder().encode(progress.output);
  const delta = progress.outputBytes - seen.bytes;

  if (delta <= bytes.length)
    return { text: new TextDecoder().decode(bytes.subarray(bytes.length - delta)), lost: false };
  const kept = newlines(progress.output);

  if (window && (bytes.length > window.maxBytes || kept > window.maxLines)) {
    const skipped = {
      bytes: delta - bytes.length,
      newlines: Math.max(0, progress.outputNewlines - seen.newlines - kept),
      endsWithNewline: progress.droppedEndsWithNewline,
    };

    return { text: progress.output, skipped, lost: false };
  }

  return { text: progress.output, lost: true };
}
