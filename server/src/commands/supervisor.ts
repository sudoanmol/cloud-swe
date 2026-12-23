import { OperationId, WorkspaceId } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import type { ShellOutputSkip, ShellOutputWindow, ShellSpillOptions } from '@earendil-works/pi-durable/env';
import { z } from 'zod';

import { quote } from '../lib/text.ts';

// Internal reconciliation record, not a public shell-execution endpoint.
export const CommandIdentity = z.strictObject({ workspaceId: WorkspaceId, operationId: OperationId });

export type CommandIdentity = z.infer<typeof CommandIdentity>;

// Transport/storage bounds, not copies of Pi's native tool parameter schemas.
export const ShellInput = z.strictObject({
  command: z.string().min(1).max(16_000),
  // Absent means the command runs until it exits. The bound is Node's setTimeout limit (~23 days).
  timeoutSeconds: z.number().positive().max(2_000_000).optional(),
  cwd: z.string().min(1).max(4096),
});

export type ShellInput = z.infer<typeof ShellInput>;

const progress = {
  identity: CommandIdentity,
  // The tail of the output the supervisor keeps, starting on a character boundary.
  output: z.string().max(64_000),
  outputBytes: z.number().int().nonnegative(),
  // Newlines in all output, and whether the text dropped before `output` ended with one: Pi's spill and skip counts.
  outputNewlines: z.int().nonnegative(),
  droppedEndsWithNewline: z.boolean(),
};

export const ShellProgress = z.discriminatedUnion('kind', [
  z.strictObject({ ...progress, kind: z.literal('running'), heartbeat: z.int().nonnegative() }),
  z.strictObject({
    ...progress,
    kind: z.literal('exited'),
    exitCode: z.int(),
    termination: z.enum(['exit', 'cancelled', 'timeout']),
  }),
]);

export type ShellProgress = z.infer<typeof ShellProgress>;

// The spill log's cap, after which it ends with a line saying so.
const LOG_BYTES = 100_000_000;

/** A file or directory of the server's own in the sandbox's /tmp. */
export const tempPath = (workspaceId: string, name: string) => '/tmp/cloud-swe-' + workspaceId + '-' + name;

export function commandPrefix(identity: CommandIdentity): string {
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

/** `envPath` is the session's env file (environments/sync.ts); its values join the command's environment. */
export function supervisorCommand(identity: CommandIdentity, input: ShellInput, envPath?: string): string {
  const intent = { identity, ...input, prefix: commandPrefix(identity), envPath };

  return 'node --input-type=module -e ' + quote(supervisor) + ' ' + quote(JSON.stringify(intent));
}

/** Whether the output went past either spill threshold, counting a last line without a newline as a line. */
export function spilled(progress: ShellProgress, spill: ShellSpillOptions): boolean {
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
  const kept = progress.output.split('\n').length - 1;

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
